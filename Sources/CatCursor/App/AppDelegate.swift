import AppKit
import SwiftUI
import Combine
import CatCursorCore

/// Coordinates the macOS Menu Bar status item, global overlay window, input/volume monitors,
/// behavioral state machine, audio synthesizer, and Mechanism Inspector window.
@MainActor
public final class AppDelegate: NSObject, NSApplicationDelegate {
    private let settings = AppSettings()
    private let stateMachine = CatStateMachine(initialPosition: NSEvent.mouseLocation)
    private let overlayWindow = CatOverlayWindow()
    private let pointerDotWindow = PointerDotWindow()
    private let petAreaBorderWindow = PetAreaBorderWindow()
    private lazy var petAreaPicker = PetAreaPickerWindowController()
    private lazy var petAgentController = PetAgentController(settings: settings)
    private let inputMonitor = InputMonitor()
    private let volumeMonitor = VolumeMonitor()
    private let soundEngine = SoundEngine()
    private lazy var inspectorController = MechanismInspectorWindowController(
        settings: settings,
        onPlayCue: { [weak self] cue in
            self?.soundEngine.play(cue)
        },
        onSandboxVolumeMeow: { [weak self] vol in
            guard let self else { return }
            if !self.settings.isEnabled { self.settings.isEnabled = true }
            self.stateMachine.handleVolumeChange(volume: vol, muted: vol <= 0.01)
        }
    )

    private var statusItem: NSStatusItem?
    private let popover = NSPopover()
    private var frameTimer: Timer?
    private var lastFrameTimestamp: CFTimeInterval = CACurrentMediaTime()
    private var cancellables: Set<AnyCancellable> = []

    public func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMenuBar()
        bindSettings()
        setupMonitors()
        startAnimationLoop()

        if settings.isEnabled {
            overlayWindow.show()
        }
    }

    public func applicationWillTerminate(_ notification: Notification) {
        frameTimer?.invalidate()
        inputMonitor.stop()
        volumeMonitor.stop()
        soundEngine.stopAll()
        overlayWindow.hide()
        pointerDotWindow.hide()
        petAreaBorderWindow.update(rect: nil, visible: false)
    }

    // MARK: - Menu Bar Setup

    private func setupMenuBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            button.image = MenuBarIconRenderer.makeMenuBarTemplateIcon(isPaused: !settings.isEnabled)
            button.toolTip = "Cat cursor"
            button.action = #selector(togglePopover(_:))
            button.target = self
        }
        statusItem = item

        popover.behavior = .transient
        popover.animates = true
        refreshPopoverContent()
    }

    private func refreshPopoverContent() {
        let view = MenuBarPopoverView(
            settings: settings,
            petAgentController: petAgentController,
            isAccessibilityTrusted: inputMonitor.isAccessibilityTrusted,
            onTriggerClip: { [weak self] clip in
                guard let self else { return }
                if !self.settings.isEnabled {
                    self.settings.isEnabled = true
                }
                self.stateMachine.triggerManualClip(clip)
            },
            onOpenInspector: { [weak self] in
                self?.popover.performClose(nil)
                self?.inspectorController.show()
            },
            onOpenAccessibility: { [weak self] in
                self?.inputMonitor.openAccessibilitySettings()
            },
            onPickPetArea: { [weak self] in
                guard let self else { return }
                self.popover.performClose(nil)
                self.petAreaPicker.begin { [weak self] rect in
                    guard let self, let rect else { return }
                    self.settings.petArea = rect
                    self.settings.followMode = .pet
                    if !self.settings.isEnabled { self.settings.isEnabled = true }
                }
            },
            onResetPetArea: { [weak self] in
                guard let self else { return }
                let screen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
                if let vf = screen?.visibleFrame {
                    self.settings.petArea = AppSettings.defaultPetArea(visibleFrame: vf)
                }
            },
            onQuit: {
                NSApp.terminate(nil)
            }
        )
        popover.contentViewController = NSHostingController(rootView: view)
    }

    @objc private func togglePopover(_ sender: AnyObject?) {
        guard let button = statusItem?.button else { return }
        if popover.isShown {
            popover.performClose(sender)
        } else {
            refreshPopoverContent()
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
        }
    }

    // MARK: - Settings & Monitor Wiring

    private func bindSettings() {
        syncSettingsToSubsystems()

        settings.objectWillChange
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.syncSettingsToSubsystems()
                }
            }
            .store(in: &cancellables)
    }

    private func syncSettingsToSubsystems() {
        soundEngine.coat = settings.coat
        soundEngine.enabled = settings.soundEnabled
        soundEngine.masterVolume = Float(settings.soundVolume)
        stateMachine.config = CatBehaviorConfig(
            reactToVolume: settings.reactToVolume,
            reactToShake: settings.reactToShake,
            reactToScroll: settings.reactToScroll,
            idleSleepEnabled: settings.idleSleepEnabled
        )
        if settings.followMode == .pet && settings.petArea == nil {
            let screen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) } ?? NSScreen.main
            if let vf = screen?.visibleFrame {
                settings.petArea = AppSettings.defaultPetArea(visibleFrame: vf)
            }
        }
        stateMachine.petArea = settings.followMode == .pet ? settings.petArea : nil
        petAreaBorderWindow.update(
            rect: settings.petArea,
            visible: settings.isEnabled && settings.followMode == .pet && settings.showPetAreaBorder,
            statusText: petAgentController.statusBanner
        )
        statusItem?.button?.image = MenuBarIconRenderer.makeMenuBarTemplateIcon(isPaused: !settings.isEnabled)
        if settings.isEnabled {
            overlayWindow.show()
        } else {
            soundEngine.syncState(clip: .idle, coat: settings.coat, dt: 1.0 / 60.0, active: false)
            overlayWindow.hide()
            pointerDotWindow.hide()
        }
    }

    private func setupMonitors() {
        inputMonitor.onLeftClick = { [weak self] point in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleLeftClick(at: point)
        }
        inputMonitor.onLeftDrag = { [weak self] point in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleLeftDrag(to: point)
        }
        inputMonitor.onLeftUp = { [weak self] in
            guard let self else { return }
            self.stateMachine.handleLeftUp()
        }
        inputMonitor.onRightClick = { [weak self] in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleRightClick()
        }
        inputMonitor.onMiddleClick = { [weak self] in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleMiddleClick()
        }
        inputMonitor.onScroll = { [weak self] dx, dy, isPrecise, isMomentum in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleScroll(
                deltaX: dx,
                deltaY: dy,
                isPrecise: isPrecise,
                isMomentum: isMomentum
            )
        }
        inputMonitor.onTogglePauseHotkey = { [weak self] in
            self?.settings.isEnabled.toggle()
        }
        inputMonitor.start()

        volumeMonitor.onVolumeChange = { [weak self] volume, muted in
            guard let self, self.settings.isEnabled else { return }
            self.stateMachine.handleVolumeChange(volume: volume, muted: muted)
        }
        volumeMonitor.start()
    }

    // MARK: - 60Hz Main Loop (runs across modal/menu tracking via `.common` mode)

    private func startAnimationLoop() {
        lastFrameTimestamp = CACurrentMediaTime()
        let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.stepFrame()
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        frameTimer = timer
    }

    private func stepFrame() {
        let now = CACurrentMediaTime()
        let dt = now - lastFrameTimestamp
        lastFrameTimestamp = now

        guard settings.isEnabled else { return }

        let pointer = NSEvent.mouseLocation
        let ppu = CatOverlayWindow.basePixelsPerUnit * settings.sizeScale

        petAgentController.tick(dt: dt)
        stateMachine.petAgentCue = petAgentController.activeCueForCat
        if settings.followMode == .pet {
            petAreaBorderWindow.update(
                rect: settings.petArea,
                visible: settings.showPetAreaBorder,
                statusText: petAgentController.statusBanner
            )
        }

        // Safety fallback: if a global leftMouseUp occurred over a secure window, exit drag cleanly
        if stateMachine.isDragging && (NSEvent.pressedMouseButtons & 1) == 0 {
            stateMachine.handleLeftUp()
        }

        stateMachine.updatePointer(
            pointer,
            followMode: settings.followMode,
            pixelsPerUnit: ppu
        )

        let snapshot = stateMachine.tick(dt: dt)
        soundEngine.syncState(
            clip: snapshot.clip,
            coat: settings.coat,
            dt: dt,
            active: settings.isEnabled
        )
        for cue in snapshot.soundCues {
            // Loops & state-edge audio (`purr`, `roll`, `fall`, `sleep`, `rub`, `drop`) are driven by `syncState`.
            switch cue {
            case .meow, .pawTap, .wakeStretch:
                soundEngine.play(cue)
            case .purr, .spinDizzy, .rollWhoosh:
                break
            }
        }

        overlayWindow.update(
            snapshot: snapshot,
            settings: settings
        )
        pointerDotWindow.update(
            pointerScreenPos: pointer,
            style: settings.pointerDotStyle,
            enabled: settings.isEnabled && settings.followMode != .pet
        )
    }
}
