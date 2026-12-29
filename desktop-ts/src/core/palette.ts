import { CatCoat } from './types';

export interface Color { r: number; g: number; b: number; a: number }

export function rgba(r: number, g: number, b: number, a: number = 1): Color {
  return { r, g, b, a };
}

export function hexColor(rgb: number, alpha: number = 1): Color {
  return rgba(((rgb >> 16) & 0xff) / 255, ((rgb >> 8) & 0xff) / 255, (rgb & 0xff) / 255, alpha);
}

export function colorToCSS(c: Color): string {
  const to255 = (v: number): number => Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `rgba(${to255(c.r)}, ${to255(c.g)}, ${to255(c.b)}, ${c.a})`;
}

export interface CatPalette {
  fur: Color;
  rim: Color;
  eye: Color;
  lid: Color;
  pupil: Color | null;
  spinLight: [number, number, number];
  spinDark: [number, number, number];
  stripe: Color | null;
  mouth: Color;
  sticker: Color;
  earFoldPitch: number;
  earFoldSplay: number;
  earScale: number;
}

const deg = Math.PI / 180;

export function paletteFor(coat: CatCoat): CatPalette {
  switch (coat) {
    case 'black':
      return {
        fur: hexColor(0x050505), rim: hexColor(0x414141), eye: hexColor(0xEAB73C), lid: hexColor(0xEAB73C),
        pupil: null, spinLight: [255, 255, 255], spinDark: [62, 62, 62], stripe: null,
        mouth: hexColor(0xA32A38), sticker: hexColor(0xF6F6F3),
        earFoldPitch: 0, earFoldSplay: 0, earScale: 1,
      };
    case 'orange':
      return {
        fur: hexColor(0xEE8E35), rim: hexColor(0xB4520F), eye: hexColor(0xFFF3D6), lid: hexColor(0x4A1F06),
        pupil: hexColor(0x1D0D04), spinLight: [255, 255, 255], spinDark: [190, 92, 20], stripe: hexColor(0xC55F14),
        mouth: hexColor(0x6B1420), sticker: hexColor(0xF6F6F3),
        earFoldPitch: 0, earFoldSplay: 0, earScale: 1,
      };
    case 'tuxedo':
      return {
        fur: hexColor(0x101116), rim: hexColor(0x4D505C), eye: hexColor(0xEAB73C), lid: hexColor(0xEAB73C),
        pupil: null, spinLight: [255, 255, 255], spinDark: [72, 74, 84], stripe: null,
        mouth: hexColor(0xA32A38), sticker: hexColor(0xF6F6F3),
        earFoldPitch: 0, earFoldSplay: 0, earScale: 1,
      };
    case 'white':
      return {
        fur: hexColor(0xF7F5F0), rim: hexColor(0xCBC7BE), eye: hexColor(0x285B8E), lid: hexColor(0x3D3A35),
        pupil: hexColor(0x162E47), spinLight: [70, 70, 74], spinDark: [205, 202, 196], stripe: null,
        mouth: hexColor(0xB84A5A), sticker: hexColor(0xDCDAD4),
        earFoldPitch: 0, earFoldSplay: 0, earScale: 1,
      };
    case 'gray':
      return {
        fur: hexColor(0x888D96), rim: hexColor(0x5E636C), eye: hexColor(0xFAF6E6), lid: hexColor(0x2A2D33),
        pupil: hexColor(0x1B1E22), spinLight: [255, 255, 255], spinDark: [92, 96, 106], stripe: hexColor(0x4E535E),
        mouth: hexColor(0x8F2D3A), sticker: hexColor(0xF6F6F3),
        earFoldPitch: 0, earFoldSplay: 0, earScale: 1,
      };
    case 'dayu':
      return {
        fur: hexColor(0x191A1F), rim: hexColor(0x6B707C), eye: hexColor(0xEFBE4A), lid: hexColor(0xEFBE4A),
        pupil: hexColor(0x201708), spinLight: [255, 255, 255], spinDark: [74, 76, 86], stripe: hexColor(0x0E0F13),
        mouth: hexColor(0xA32A38), sticker: hexColor(0xF6F6F3),
        earFoldPitch: 78.0 * deg, earFoldSplay: 48.0 * deg, earScale: 0.72,
      };
  }
}

export const CatPalettes = {
  colInk: hexColor(0x050505),
  colSticker: hexColor(0xF6F6F3),
  colAmber: hexColor(0xEAB73C),
  colGrey: hexColor(0x8D8D8D),
  forCoat: paletteFor,
};
