type IconProps = { size?: number };

function svg(path: string, size = 16) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={path} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function IconBolt({ size }: IconProps) {
  return svg("M13 2 4 14h7l-1 8 9-12h-7l1-8Z", size);
}

export function IconPlus({ size }: IconProps) {
  return svg("M12 5v14M5 12h14", size);
}

export function IconDoc({ size }: IconProps) {
  return svg("M7 3h7l5 5v13H7V3Zm7 0v5h5", size);
}

export function IconSettings({ size }: IconProps) {
  return svg(
    "M12 8.5A3.5 3.5 0 1 0 12 15.5 3.5 3.5 0 0 0 12 8.5ZM4 12h2m12 0h2M12 4v2m0 12v2M6.2 6.2l1.4 1.4m8.8 8.8 1.4 1.4m0-11.6-1.4 1.4M7.6 16.4 6.2 17.8",
    size,
  );
}

export function IconBack({ size }: IconProps) {
  return svg("M15 6 9 12l6 6", size);
}

export function IconPlug({ size }: IconProps) {
  return svg("M8 7V3m8 4V3M7 7h10v5a5 5 0 0 1-10 0V7Zm5 10v4", size);
}

export function IconSliders({ size }: IconProps) {
  return svg("M4 7h16M4 17h16M8 7v0m8 10v0M8 4v6m8 4v6", size);
}

export function IconPaperclip({ size }: IconProps) {
  return svg("M8 12.5 14.5 6a3 3 0 1 1 4.2 4.2L10 19a4.5 4.5 0 0 1-6.4-6.4L13 3.2", size);
}

export function IconSend({ size }: IconProps) {
  return svg("M4 12 20 4l-6 16-2.5-6.5L4 12Z", size);
}

export function IconCopy({ size }: IconProps) {
  return svg("M8 8h11v11H8V8Zm-3 8H4V5h11v1", size);
}

export function IconCheck({ size }: IconProps) {
  return svg("M5 12.5 10 17l9-10", size);
}

export function IconAlert({ size }: IconProps) {
  return svg("M12 4 3 20h18L12 4Zm0 6v5m0 3h.01", size);
}

export function IconClock({ size }: IconProps) {
  return svg("M12 7v5l3 2M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z", size);
}

export function IconTrash({ size }: IconProps) {
  return svg("M5 7h14M9 7V5h6v2m-8 0 1 13h8l1-13", size);
}

export function IconEye({ size }: IconProps) {
  return svg("M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Zm10 3a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", size);
}

export function IconInfo({ size }: IconProps) {
  return svg("M12 8h.01M11 12h1v5h1M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z", size);
}

export function IconGrip({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="9" cy="7" r="1.4" />
      <circle cx="15" cy="7" r="1.4" />
      <circle cx="9" cy="12" r="1.4" />
      <circle cx="15" cy="12" r="1.4" />
      <circle cx="9" cy="17" r="1.4" />
      <circle cx="15" cy="17" r="1.4" />
    </svg>
  );
}

export function IconMonitor({ size }: IconProps) {
  return svg("M4 5h16v11H4V5Zm4 14h8", size);
}

export function IconKey({ size }: IconProps) {
  return svg("M8 14a4 4 0 1 1 3.5-6H21v3h-2v2h-3v-2h-4.1A4 4 0 0 1 8 14Z", size);
}
