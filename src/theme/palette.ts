/**
 * Dojo Unified Color System (Borderless Neutral Gray Ramp + Restrained Accents)
 *
 * UI Surfaces: 7-step Neutral Gray Ramp (#0b0b0c -> #323238)
 * Accent 1 (Primary): Studio Cobalt Blue
 * Accent 2 (Secondary): Industrial Warm Orange
 * Semantic & Axis: Red (X) / Green (Y) / Blue (Z) / Yellow (Warning/Dirty)
 */
export const DOJO_PALETTE = {
  // Neutral Gray Ramp (3D engine & UI aligned)
  gray950: 0x0b0b0c, // --gray-gutter
  gray925: 0x101012, // --gray-sunken
  gray900: 0x131315, // --gray-tabwell
  gray850: 0x18181b, // --gray-panel
  gray800: 0x202024, // --gray-elevated-1
  gray750: 0x28282d, // --gray-elevated-2
  gray700: 0x323238, // --gray-elevated-3
  gray600: 0x3f3f46,
  gray500: 0x686872,
  gray300: 0x9e9ea7,
  gray100: 0xececef,

  // Highlight 1: Cobalt Blue (restrained selection / active / SpinBox fill)
  blue300: 0x7cc4fa,
  blue400: 0x4da3ff,
  blue500: 0x2f81f7,
  blue600: 0x1f6feb,
  blue800: 0x173b7a,

  // Highlight 2: Industrial Orange (NotifyState / highlight / primary trigger)
  orange300: 0xffb076,
  orange400: 0xff9244,
  orange500: 0xff7a1a,
  orange600: 0xe05e00,
  orange800: 0x6b2f08,

  // Semantic & Axis Colors (Red / Yellow / Green / Z-Blue)
  red500: 0xef4444,
  yellow500: 0xeab308,
  green500: 0x22c55e,
  axisZ: 0x3b82f6,
} as const;
