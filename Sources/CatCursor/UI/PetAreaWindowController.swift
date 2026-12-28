import AppKit

/// Persistent, click-through dashed outline marking the cat's Desktop pet roaming area.
@MainActor
public final class PetAreaBorderWindow {
    private let panel: NSPanel
    private let borderView: PetAreaBorderView

    public init() {
        let frame = NSRect(x: 0, y: 0, width: 200, height: 200)
        panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.ignoresMouseEvents = true
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = true
        panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.cursorWindow)) - 1)
        panel.collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary,
            .stationary,
            .ignoresCycle
        ]
        borderView = PetAreaBorderView(frame: NSRect(origin: .zero, size: frame.size))
        panel.contentView = borderView
    }

    public func update(rect: CGRect?, visible: Bool) {
        guard visible, let rect else {
            if panel.isVisible { panel.orderOut(nil) }
            return
        }
        // Draw slightly inside the logical boundary so the border never clips.
        let box = rect.insetBy(dx: 4, dy: 4)
        if panel.frame != box {
            panel.setFrame(box, display: true)
            borderView.frame = NSRect(origin: .zero, size: box.size)
            borderView.needsDisplay = true
        }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }
}

private final class PetAreaBorderView: NSView {
    override var isOpaque: Bool { false }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        let path = CGPath(
            roundedRect: bounds.insetBy(dx: 1.5, dy: 1.5),
            cornerWidth: 14,
            cornerHeight: 14,
            transform: nil
        )
        ctx.saveGState()
        ctx.addPath(path)
        ctx.setStrokeColor(CGColor(srgbRed: 0.918, green: 0.718, blue: 0.239, alpha: 0.72))
        ctx.setLineWidth(2)
        ctx.setLineDash(phase: 0, lengths: [7, 6])
        ctx.strokePath()
        ctx.restoreGState()
    }
}

private final class AreaPickerPanel: NSPanel {
    var onCancel: (() -> Void)?
    override var canBecomeKey: Bool { true }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onCancel?()
        } else {
            super.keyDown(with: event)
        }
    }
}

/// Full-screen selection overlay owned by `PetAreaPickerWindowController`.
private final class AreaPickerView: NSView {
    var startPoint: CGPoint = .zero // Screen coordinates
    var currentPoint: CGPoint = .zero // Screen coordinates
    var isDragging = false
    var selection: CGRect? = nil { didSet { needsDisplay = true } }
    var screenFrameOrigin: CGPoint = .zero
    var onFinish: ((CGRect?) -> Void)?

    override var isOpaque: Bool { false }
    override var acceptsFirstResponder: Bool { true }

    override func mouseDown(with event: NSEvent) {
        let pt = windowPointToScreen(event.locationInWindow)
        startPoint = pt
        currentPoint = pt
        isDragging = true
        selection = nil
    }

    override func mouseDragged(with event: NSEvent) {
        guard isDragging else { return }
        currentPoint = windowPointToScreen(event.locationInWindow)
        let rect = Self.makeRect(from: startPoint, to: currentPoint)
        selection = rect.width >= 4 && rect.height >= 4 ? rect : nil
    }

    override func mouseUp(with event: NSEvent) {
        guard isDragging else { return }
        isDragging = false
        currentPoint = windowPointToScreen(event.locationInWindow)
        let rect = Self.makeRect(from: startPoint, to: currentPoint)
        // Require a box big enough for the cat to roam; tiny clicks just reset the drag.
        if rect.width >= 120, rect.height >= 120 {
            onFinish?(rect)
        } else {
            selection = nil
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onFinish?(nil)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { // Escape
            onFinish?(nil)
        } else {
            super.keyDown(with: event)
        }
    }

    private func windowPointToScreen(_ pt: NSPoint) -> CGPoint {
        guard let window else { return CGPoint(x: pt.x, y: pt.y) }
        return CGPoint(x: window.frame.origin.x + pt.x, y: window.frame.origin.y + pt.y)
    }

    private static func makeRect(from a: CGPoint, to b: CGPoint) -> CGRect {
        CGRect(
            x: min(a.x, b.x),
            y: min(a.y, b.y),
            width: abs(b.x - a.x),
            height: abs(b.y - a.y)
        )
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        let bounds = self.bounds
        ctx.saveGState()
        ctx.setFillColor(CGColor(srgbRed: 0.04, green: 0.04, blue: 0.06, alpha: 0.22))
        if let sel = selection, !sel.isEmpty {
            let local = sel.offsetBy(dx: -screenFrameOrigin.x, dy: -screenFrameOrigin.y)
            ctx.beginPath()
            ctx.addRect(bounds)
            ctx.addRect(local)
            ctx.drawPath(using: .eoFill)
            ctx.setFillColor(CGColor(srgbRed: 0.918, green: 0.718, blue: 0.239, alpha: 0.14))
            ctx.fill(local)
            ctx.setStrokeColor(CGColor(srgbRed: 0.918, green: 0.718, blue: 0.239, alpha: 0.98))
            ctx.setLineWidth(2.5)
            ctx.stroke(local)
        } else {
            ctx.fill(bounds)
        }
        ctx.restoreGState()

        let hint = selection == nil
            ? "Drag anywhere to draw the cat's roaming area  ·  Esc to cancel"
            : "Release to confirm  ·  or drag again  ·  Esc to cancel"
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 15, weight: .semibold),
            .foregroundColor: NSColor.white
        ]
        let size = (hint as NSString).size(withAttributes: attrs)
        let pill = NSRect(
            x: bounds.midX - size.width * 0.5 - 16,
            y: bounds.maxY - 64,
            width: size.width + 32,
            height: 34
        )
        ctx.saveGState()
        let pillPath = CGPath(roundedRect: pill, cornerWidth: 17, cornerHeight: 17, transform: nil)
        ctx.addPath(pillPath)
        ctx.setFillColor(CGColor(srgbRed: 0.05, green: 0.05, blue: 0.07, alpha: 0.82))
        ctx.fillPath()
        ctx.restoreGState()
        (hint as NSString).draw(
            at: CGPoint(x: pill.minX + 16, y: pill.minY + (34 - size.height) * 0.5),
            withAttributes: attrs
        )
    }
}

/// Presents a screen-covering drag overlay so the user can define the roaming rectangle.
@MainActor
public final class PetAreaPickerWindowController {
    private var panel: AreaPickerPanel?
    private var completion: ((CGRect?) -> Void)?

    public init() {}

    public func begin(onFinish: @escaping (CGRect?) -> Void) {
        // Cancel any in-flight picker before starting a new one.
        if panel != nil { dismiss(returning: nil) }

        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main
        guard let screen else { return }

        self.completion = onFinish
        let panel = AreaPickerPanel(
            contentRect: screen.frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .screenSaver
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.hidesOnDeactivate = false

        let view = AreaPickerView(frame: NSRect(origin: .zero, size: screen.frame.size))
        view.screenFrameOrigin = screen.frame.origin
        view.onFinish = { [weak self] rect in
            self?.dismiss(returning: rect)
        }
        panel.contentView = view
        panel.onCancel = { [weak self] in
            self?.dismiss(returning: nil)
        }

        self.panel = panel
        // Temporarily activate so keyboard events (Esc) and drawing reach the picker reliably.
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(view)
    }

    private func dismiss(returning rect: CGRect?) {
        if let panel {
            panel.onCancel = nil
            (panel.contentView as? AreaPickerView)?.onFinish = nil
            panel.orderOut(nil)
            panel.close()
        }
        panel = nil
        if NSApp.activationPolicy() != .prohibited {
            NSApp.setActivationPolicy(.accessory)
        }
        let cb = completion
        completion = nil
        cb?(rect)
    }
}
