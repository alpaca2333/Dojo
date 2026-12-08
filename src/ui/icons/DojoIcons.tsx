import { useId } from 'react';

export interface IconProps {
  size?: number;
  className?: string;
}

const baseProps = (size: number, className?: string) => ({
  width: size,
  height: size,
  viewBox: '0 0 16 16',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className: className ? `dojo-icon ${className}` : 'dojo-icon',
  'aria-hidden': true as const,
});

export function IconPlay({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 3.2L12.5 8L4.5 12.8V3.2Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconPause({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="4" y="3.2" width="2.6" height="9.6" rx="0.6" fill="currentColor" stroke="none" />
      <rect x="9.4" y="3.2" width="2.6" height="9.6" rx="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconStepForward({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 3.5L9.5 8L3.5 12.5V3.5Z" fill="currentColor" stroke="none" />
      <path d="M11.8 3.5V12.5" strokeWidth="1.8" />
    </svg>
  );
}

export function IconStepBack({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12.5 3.5L6.5 8L12.5 12.5V3.5Z" fill="currentColor" stroke="none" />
      <path d="M4.2 3.5V12.5" strokeWidth="1.8" />
    </svg>
  );
}

export function IconJump({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 13V4" />
      <path d="M4.6 7.4L8 4L11.4 7.4" />
      <path d="M3.5 13H12.5" />
    </svg>
  );
}

export function IconLoop({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M11.5 3.5L13.5 5.5L11.5 7.5" />
      <path d="M2.8 8V6.5C2.8 5.95 3.25 5.5 3.8 5.5H13.2" />
      <path d="M4.5 12.5L2.5 10.5L4.5 8.5" />
      <path d="M13.2 8V9.5C13.2 10.05 12.75 10.5 12.2 10.5H2.8" />
    </svg>
  );
}

export function IconEye({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M1.8 8C3.2 5.2 5.4 3.8 8 3.8C10.6 3.8 12.8 5.2 14.2 8C12.8 10.8 10.6 12.2 8 12.2C5.4 12.2 3.2 10.8 1.8 8Z" />
      <circle cx="8" cy="8" r="2" />
    </svg>
  );
}

export function IconCube({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2L13.2 5V11L8 14L2.8 11V5L8 2Z" />
      <path d="M8 8L13.2 5" />
      <path d="M8 8L2.8 5" />
      <path d="M8 8V14" />
    </svg>
  );
}

export function IconBone({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="4.5" cy="11.5" r="1.8" />
      <circle cx="11.5" cy="4.5" r="1.8" />
      <path d="M5.8 10.2L10.2 5.8" />
    </svg>
  );
}

export function IconSocket({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2V5.2M8 10.8V13.8M2.2 8H5.2M10.8 8H13.8" />
    </svg>
  );
}

export function IconSparkles({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9 2L4.2 8.6H8.2L7 14L11.8 7.4H7.8L9 2Z" />
    </svg>
  );
}

export function IconSliders({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.5 4.5H13.5M2.5 8H13.5M2.5 11.5H13.5" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" />
      <circle cx="10.5" cy="8" r="1.4" fill="currentColor" />
      <circle cx="6.5" cy="11.5" r="1.4" fill="currentColor" />
    </svg>
  );
}

export function IconWorld({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M2.6 8H13.4" />
      <ellipse cx="8" cy="8" rx="2.7" ry="5.6" />
    </svg>
  );
}

export function IconCharacter({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="4.2" r="2" />
      <path d="M4.2 13.5C4.5 10.6 6 9.2 8 9.2C10 9.2 11.5 10.6 11.8 13.5" />
    </svg>
  );
}

export function IconFilm({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.4" />
      <path d="M5 3.2V12.8M11 3.2V12.8M2.2 6.4H5M2.2 9.6H5M11 6.4H13.8M11 9.6H13.8" />
    </svg>
  );
}

export function IconActivity({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2 8.5H4.8L6.5 4L9.3 12L11.2 8.5H14" />
    </svg>
  );
}

export function IconOutliner({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3 4H13M6 8H13M6 12H13" />
      <circle cx="3.5" cy="8" r="0.8" fill="currentColor" stroke="none" />
      <circle cx="3.5" cy="12" r="0.8" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconCameraReset({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.8 5.5V3.5C2.8 3.1 3.1 2.8 3.5 2.8H5.5" />
      <path d="M10.5 2.8H12.5C12.9 2.8 13.2 3.1 13.2 3.5V5.5" />
      <path d="M13.2 10.5V12.5C13.2 12.9 12.9 13.2 12.5 13.2H10.5" />
      <path d="M5.5 13.2H3.5C3.1 13.2 2.8 12.9 2.8 12.5V10.5" />
      <circle cx="8" cy="8" r="1.8" />
    </svg>
  );
}

export function IconSun({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="8" r="2.6" />
      <path d="M8 2V3.3M8 12.7V14M2 8H3.3M12.7 8H14M3.8 3.8L4.7 4.7M11.3 11.3L12.2 12.2M12.2 3.8L11.3 4.7M4.7 11.3L3.8 12.2" />
    </svg>
  );
}

export function IconSearch({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="7.2" cy="7.2" r="4.2" />
      <path d="M10.5 10.5L13.5 13.5" />
    </svg>
  );
}

export function IconArrowLeft({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M10.5 3.5L6 8L10.5 12.5" />
    </svg>
  );
}

export function IconArrowRight({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5.5 3.5L10 8L5.5 12.5" />
    </svg>
  );
}

export function IconChevronRight({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6 3.5L10.5 8L6 12.5" />
    </svg>
  );
}

export function IconChevronDown({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 6L8 10.5L12.5 6" />
    </svg>
  );
}

export function IconReset({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 5.2L2.5 7.2L4.5 9.2" />
      <path d="M2.8 7.2H9.2C11.2 7.2 12.8 8.6 12.8 10.4C12.8 11.9 11.6 13 10 13H6.5" />
    </svg>
  );
}

export function IconCheck({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.2 8.2L6.5 11.5L12.8 4.8" strokeWidth="1.9" />
    </svg>
  );
}

export function IconClose({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4 4L12 12M12 4L4 12" />
    </svg>
  );
}

export function IconMaximize({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3" y="3" width="10" height="10" rx="1.2" />
    </svg>
  );
}

export function IconFullscreen({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.4 6V3.2C2.4 2.8 2.8 2.4 3.2 2.4H6" />
      <path d="M10 2.4H12.8C13.2 2.4 13.6 2.8 13.6 3.2V6" />
      <path d="M13.6 10V12.8C13.6 13.2 13.2 13.6 12.8 13.6H10" />
      <path d="M6 13.6H3.2C2.8 13.6 2.4 13.2 2.4 12.8V10" />
    </svg>
  );
}

export function IconFullscreenExit({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6 2.4V5.2C6 5.6 5.6 6 5.2 6H2.4" />
      <path d="M13.6 6H10.8C10.4 6 10 5.6 10 5.2V2.4" />
      <path d="M10 13.6V10.8C10 10.4 10.4 10 10.8 10H13.6" />
      <path d="M2.4 10H5.2C5.6 10 6 10.4 6 10.8V13.6" />
    </svg>
  );
}

export function IconRestore({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.6" y="5" width="8" height="8" rx="1" />
      <path d="M5.4 5V3.4C5.4 3 5.7 2.6 6.2 2.6H12.6C13 2.6 13.4 3 13.4 3.4V9.8C13.4 10.2 13 10.6 12.6 10.6H10.6" />
    </svg>
  );
}

export function IconPinLeft({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.2" />
      <path d="M5.6 2.8V13.2" />
      <path d="M10.4 6.2L8.4 8L10.4 9.8" />
    </svg>
  );
}

export function IconPinRight({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.2" />
      <path d="M10.4 2.8V13.2" />
      <path d="M5.6 6.2L7.6 8L5.6 9.8" />
    </svg>
  );
}

export function IconDockInLayout({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.2" />
      <path d="M2.2 9.4H13.8" />
      <path d="M6.2 6.8L8 4.8L9.8 6.8" />
    </svg>
  );
}

export function IconFloatWindow({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6.5 3H3.5C3 3 2.6 3.4 2.6 3.9V12.1C2.6 12.6 3 13 3.5 13H11.7C12.2 13 12.6 12.6 12.6 12.1V9.1" />
      <path d="M9 2.6H13.4V7" />
      <path d="M13.2 2.8L7.8 8.2" />
    </svg>
  );
}

export function IconFile({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.5 1.5h5.8L13 5.2v9.3H3.5z M9 1.8v3.7h3.7" />
    </svg>
  );
}

export function IconFolder({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.2 4.4C2.2 3.7 2.7 3.2 3.4 3.2H6.4L7.8 4.8H12.6C13.3 4.8 13.8 5.3 13.8 6V11.6C13.8 12.3 13.3 12.8 12.6 12.8H3.4C2.7 12.8 2.2 12.3 2.2 11.6V4.4Z" />
    </svg>
  );
}

/**
 * UE5 Content Browser style filled folder tile graphic (warm ochre-gold with
 * recessed tab crease and soft bevel, no outer card frame).
 */
export function IconUeFolder({ size = 88, className }: IconProps) {
  const uid = useId();
  const tabGradId = `${uid}-tab`;
  const bodyGradId = `${uid}-body`;
  const bevelGradId = `${uid}-bevel`;
  const height = Math.round(size * (82 / 104));

  return (
    <svg
      width={size}
      height={height}
      viewBox="0 0 104 82"
      fill="none"
      className={className ? `dojo-icon ${className}` : 'dojo-icon'}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={tabGradId} x1="25" y1="3" x2="25" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9f7d46" />
          <stop offset="52%" stopColor="#866737" />
          <stop offset="100%" stopColor="#463317" />
        </linearGradient>
        <linearGradient id={bodyGradId} x1="68" y1="10" x2="10" y2="79" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#96743f" />
          <stop offset="48%" stopColor="#a7834a" />
          <stop offset="100%" stopColor="#b08b4f" />
        </linearGradient>
        <linearGradient id={bevelGradId} x1="52" y1="11" x2="52" y2="78" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#f5dfb3" stopOpacity="0.34" />
          <stop offset="75%" stopColor="#f5dfb3" stopOpacity="0" />
        </linearGradient>
      </defs>
      {/* Back tab with recessed shadow crease */}
      <path
        d="M2 7.2C2 4.88 3.88 3 6.2 3H38.6C39.82 3 40.98 3.53 41.78 4.45L47.1 10.55C47.34 10.82 47.43 11.18 47.36 11.54L44.8 25.4H2V7.2Z"
        fill={`url(#${tabGradId})`}
      />
      {/* Subtle top edge highlight on back tab */}
      <path
        d="M6.2 3.55H38.6C39.65 3.55 40.66 4.01 41.35 4.8L46.45 10.65"
        stroke="#e8cb94"
        strokeOpacity="0.24"
        strokeWidth="1"
        strokeLinecap="round"
      />
      {/* Main front flap rising smoothly on the right shoulder */}
      <path
        d="M2 20.6C2 19.44 2.94 18.5 4.1 18.5H39.1C40.38 18.5 41.58 17.92 42.38 16.92L47.05 11.08C47.25 10.83 47.55 10.68 47.88 10.68H97.8C100.12 10.68 102 12.56 102 14.88V76.9C102 77.5 101.5 78 100.9 78H3.1C2.5 78 2 77.5 2 76.9V20.6Z"
        fill={`url(#${bodyGradId})`}
      />
      {/* Soft top-rim inner highlight */}
      <path
        d="M2.6 76.8V20.6C2.6 19.77 3.27 19.1 4.1 19.1H39.1C40.56 19.1 41.94 18.44 42.85 17.3L47.52 11.46C47.61 11.35 47.74 11.28 47.88 11.28H97.8C99.79 11.28 101.4 12.89 101.4 14.88V76.8"
        stroke={`url(#${bevelGradId})`}
        strokeWidth="1.2"
        fill="none"
      />
      {/* Crisp dark bottom rim */}
      <path
        d="M2 76.8H102C102 77.74 101.24 78.5 100.3 78.5H3.7C2.76 78.5 2 77.74 2 76.8Z"
        fill="#5a421f"
        fillOpacity="0.65"
      />
    </svg>
  );
}

export function IconPlus({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 3V13M3 8H13" />
    </svg>
  );
}

export function IconTrash({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3.2 4.5H12.8" />
      <path d="M6 4.5V3.2C6 2.8 6.3 2.5 6.7 2.5H9.3C9.7 2.5 10 2.8 10 3.2V4.5" />
      <path d="M4.4 4.5L5 12.6C5 13.1 5.4 13.5 5.9 13.5H10.1C10.6 13.5 11 13.1 11 12.6L11.6 4.5" />
    </svg>
  );
}

export function IconSave({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M3 2.8H10.8L13.2 5.2V12.6C13.2 13 12.9 13.2 12.5 13.2H3.5C3.1 13.2 2.8 13 2.8 12.6V3.5C2.8 3.1 3 2.8 3 2.8Z" />
      <path d="M5.2 2.8V6H10.2V2.8" />
      <rect x="5" y="8.8" width="6" height="4.4" rx="0.5" />
    </svg>
  );
}

export function IconRefresh({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12.8 7.5A4.8 4.8 0 1 1 11.4 4.4" />
      <path d="M12.5 2.4V5H9.9" />
    </svg>
  );
}

export function IconUpload({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 10.5V3.2" />
      <path d="M5.2 5.8L8 3L10.8 5.8" />
      <path d="M2.8 10.6V12.2C2.8 12.7 3.2 13 3.7 13H12.3C12.8 13 13.2 12.7 13.2 12.2V10.6" />
    </svg>
  );
}

export function IconEdit({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9.8 3.2L12.8 6.2L5.6 13.4H2.6V10.4L9.8 3.2Z" />
    </svg>
  );
}

export function IconLayout({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.2" />
      <path d="M6.2 2.8V13.2M6.2 8.2H13.8" />
    </svg>
  );
}

export function IconExpandAll({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 6L8 2.8L11.5 6" />
      <path d="M4.5 10L8 13.2L11.5 10" />
    </svg>
  );
}

export function IconCollapseAll({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 3.2L8 6.4L11.5 3.2" />
      <path d="M4.5 12.8L8 9.6L11.5 12.8" />
    </svg>
  );
}

export function IconFilter({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.4 3.4H13.6L9.4 8.2V12.4L6.6 13.6V8.2L2.4 3.4Z" />
    </svg>
  );
}

export function IconExternal({ size = 12, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M6.5 3.2H3.5C3.1 3.2 2.8 3.5 2.8 3.9V12.1C2.8 12.5 3.1 12.8 3.5 12.8H11.7C12.1 12.8 12.4 12.5 12.4 12.1V9.1" />
      <path d="M8.8 2.8H13.2V7.2" />
      <path d="M13 3L7.5 8.5" />
    </svg>
  );
}

export function IconMagnet({ size = 13, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4 3V8.2C4 10.4 5.8 12.2 8 12.2C10.2 12.2 12 10.4 12 8.2V3" />
      <path d="M4 5.5H6.2M9.8 5.5H12" />
    </svg>
  );
}

export function IconBolt({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M9.2 2L3.8 8.8H7.8L6.8 14L12.2 7.2H8.2L9.2 2Z" />
    </svg>
  );
}

export function IconSchema({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="4" cy="4.2" r="1.6" />
      <circle cx="12" cy="4.2" r="1.6" />
      <circle cx="8" cy="11.8" r="1.6" />
      <path d="M5.4 5L7.1 10.4M10.6 5L8.9 10.4M5.6 4.2H10.4" />
    </svg>
  );
}

export function IconDatabase({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <ellipse cx="8" cy="4" rx="5" ry="1.9" />
      <path d="M3 4V12C3 13.05 5.24 13.9 8 13.9C10.76 13.9 13 13.05 13 12V4" />
      <path d="M3 8C3 9.05 5.24 9.9 8 9.9C10.76 9.9 13 9.05 13 8" />
    </svg>
  );
}

export function IconCompass({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <circle cx="8" cy="8" r="5.6" />
      <path d="M10.4 5.6L9 9L5.6 10.4L7 7L10.4 5.6Z" />
    </svg>
  );
}

export function IconBlueprint({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2" y="3" width="4.2" height="3.6" rx="0.8" />
      <rect x="2" y="9.4" width="4.2" height="3.6" rx="0.8" />
      <rect x="9.8" y="6.2" width="4.2" height="3.6" rx="0.8" />
      <path d="M6.2 4.8H8V8H9.8M6.2 11.2H8V8" />
    </svg>
  );
}

export function IconMouseRMB({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path
        d="M8 1.8 A4.5 4.5 0 0 1 12.5 6.3 V7.4 H8 Z"
        fill="currentColor"
        stroke="none"
      />
      <rect
        x="3.5"
        y="1.8"
        width="9"
        height="12.4"
        rx="4.5"
        stroke="rgba(255, 255, 255, 0.8)"
        strokeWidth="1.35"
      />
      <path
        d="M8 1.8 V7.4 M3.5 7.4 H12.5"
        stroke="rgba(255, 255, 255, 0.7)"
        strokeWidth="1.2"
      />
    </svg>
  );
}

export function IconScene({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M2.2 11.8L8 14L13.8 11.8V4.2L8 2L2.2 4.2V11.8Z" />
      <path d="M2.2 4.2L8 6.4L13.8 4.2" />
      <path d="M8 6.4V14" />
      <circle cx="8" cy="4.2" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconPrefab({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2L13 4.8V11.2L8 14L3 11.2V4.8L8 2Z" />
      <path d="M5.5 6.4L8 7.8L10.5 6.4" />
      <path d="M8 7.8V10.6" />
    </svg>
  );
}

export function IconCode({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M5.6 4.2L2.2 8L5.6 11.8" />
      <path d="M10.4 4.2L13.8 8L10.4 11.8" />
      <path d="M9 3.4L7 12.6" />
    </svg>
  );
}

export function IconStop({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3.5" y="3.5" width="9" height="9" rx="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function IconUndo({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4.5 6.5H10.2C12 6.5 13.4 7.8 13.4 9.5C13.4 11.2 12 12.5 10.2 12.5H7.2" />
      <path d="M6.8 4L4.2 6.5L6.8 9" />
    </svg>
  );
}

export function IconRedo({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M11.5 6.5H5.8C4 6.5 2.6 7.8 2.6 9.5C2.6 11.2 4 12.5 5.8 12.5H8.8" />
      <path d="M9.2 4L11.8 6.5L9.2 9" />
    </svg>
  );
}

export function IconTerminal({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.4" />
      <path d="M4.6 6.2L6.8 8L4.6 9.8" />
      <path d="M8.2 10H11.4" />
    </svg>
  );
}

export function IconCursor({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M4 2.5L12.5 8.2L8.6 9.1L10.4 13L8.8 13.8L7 9.9L4 12V2.5Z" />
    </svg>
  );
}

export function IconMove({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M8 2V14M2 8H14" />
      <path d="M6.2 3.8L8 2L9.8 3.8M6.2 12.2L8 14L9.8 12.2" />
      <path d="M3.8 6.2L2 8L3.8 9.8M12.2 6.2L14 8L12.2 9.8" />
    </svg>
  );
}

export function IconRotate({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <path d="M12.8 8A4.8 4.8 0 1 1 11.1 4.3" />
      <path d="M11.5 2.2V5.2H8.5" />
    </svg>
  );
}

export function IconScale({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="2.5" y="8.5" width="5" height="5" rx="0.6" />
      <path d="M8.5 7.5L13.5 2.5M9.5 2.5H13.5V6.5" />
    </svg>
  );
}

export function IconLock({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
      <path d="M5.5 7V5.2A2.5 2.5 0 0 1 10.5 5.2V7" />
    </svg>
  );
}

export function IconUnlock({ size = 14, className }: IconProps) {
  return (
    <svg {...baseProps(size, className)}>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.2" />
      <path d="M5.5 7V5.2A2.5 2.5 0 0 1 10.2 4" />
    </svg>
  );
}
