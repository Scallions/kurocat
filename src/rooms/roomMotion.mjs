export const ROOM_BREEDS = ['black', 'ragdoll', 'orange-tabby', 'calico', 'tuxedo', 'siamese', 'dafeiyu'];
const layouts = ['65', '98', '108', 'macbook'];
const collars = ['none', 'red', 'blue', 'pink', 'green'];
const actions = new Set(['key', 'left', 'right', 'middle', 'wheel-up', 'wheel-down', 'move-left', 'move-right', 'move-up', 'move-down']);
const skinColors = [
  'furSecondaryColor', 'outlineColor', 'legLineColor', 'maskColor', 'foreheadBridgeColor', 'flankColor',
  'bellyBibColor', 'stripeColor', 'calicoPatchColor', 'earOuterColor', 'earTipColor', 'earInnerColor',
  'earTuftColor', 'tailColor', 'tailTipColor', 'eyeColorBottom', 'pupilColor', 'eyeRimColor', 'squintColor',
  'squintGlowColor', 'noseColor', 'mouthColor', 'blushColor', 'whiskerColor', 'armColor', 'pawColor',
  'pawOutlineColor', 'armCreaseColor', 'accentColor', 'accentSideColor', 'rightEyeColorTop',
  'rightEyeColorBottom', 'eyebrowColor',
];
const skinShapes = ['pattern', 'faceShape', 'earShape', 'pupilShape', 'noseShape', 'mouthShape', 'eyebrowStyle'];
const skinRatios = [
  'headWidth', 'jawSquareness', 'earScale', 'earSpacing', 'earTilt', 'eyeSquint', 'eyeScale', 'eyeAspect',
  'eyeSpacing', 'eyeOffsetY', 'eyeTilt', 'pupilScale', 'noseScale', 'noseOffsetY', 'mouthScale',
  'mouthOffsetY', 'whiskerLength', 'blushScale', 'bodyChubbiness',
];
const skinFlags = ['tailFluffy', 'tailStripes', 'eyeCatchlight', 'blushAlways'];
const colorString = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|rgba?\([\d.,% -]{3,28}\))$/i;
const isColor = (value) => typeof value === 'string' && colorString.test(value);

function readRoomSkin(value) {
  if (!value || typeof value !== 'object' || !isColor(value.furColor) || !isColor(value.eyeColorTop)) return null;
  const skin = {
    id: 'room-custom', name: 'KuroCat', builtin: false, furColor: value.furColor, eyeColorTop: value.eyeColorTop,
  };
  // Keep a full room snapshot within the Tailcat frame limit, even with twelve custom cats.
  const fit = (key, value) => {
    skin[key] = value;
    if (JSON.stringify(skin).length > 1500) delete skin[key];
  };
  for (const key of skinColors) if (isColor(value[key])) fit(key, value[key]);
  for (const key of skinShapes) if (typeof value[key] === 'string' && /^[a-z]{1,10}$/.test(value[key])) fit(key, value[key]);
  for (const key of skinRatios) {
    if (Number.isFinite(value[key]) && Math.abs(value[key]) <= 100) fit(key, Math.round(value[key] * 1000) / 1000);
  }
  for (const key of skinFlags) if (typeof value[key] === 'boolean') fit(key, value[key]);
  if (Array.isArray(value.spots)) {
    const spots = [];
    for (const spot of value.spots.slice(0, 24)) {
      if (!spot || !['head', 'body', 'leftArm', 'rightArm'].includes(spot.part) || !isColor(spot.color)) continue;
      const { part, color, x, y, rx, ry, rotation = 0, opacity = 1 } = spot;
      if (![x, y, rx, ry, rotation, opacity].every((number) => Number.isFinite(number) && Math.abs(number) <= 360) ||
          rx <= 0 || ry <= 0 || opacity < 0 || opacity > 1) continue;
      const next = [...spots, { part, color, x, y, rx, ry, rotation, opacity }];
      if (JSON.stringify({ ...skin, spots: next }).length > 1500) break;
      spots.push(next[next.length - 1]);
    }
    if (spots.length) skin.spots = spots;
  }
  return skin;
}

export function readRoomAppearance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    breed: ROOM_BREEDS.includes(value.breed) ? value.breed : null,
    layout: layouts.includes(value.layout) ? value.layout : '65',
    orientation: value.orientation === 'viewer' ? 'viewer' : 'cat',
    whiteKeyboard: value.whiteKeyboard === true,
    trackpad: value.trackpad === true,
    collar: collars.includes(value.collar) ? value.collar : 'none',
    skin: readRoomSkin(value.skin),
  };
}

export function readRoomMotion(value) {
  if (!Array.isArray(value) || value.length > actions.size || !value.every((action) => actions.has(action))) return null;
  return [...new Set(value)];
}
