export function LogoMark({ size = 36 }: { size?: number }) {
  return (
    <svg
      className="logo-mark"
      width={size}
      height={size}
      viewBox="0 0 80 80"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="12" y="16" width="23" height="48" rx="6" fill="var(--logo-ink)" />
      <rect
        x="41"
        y="31"
        width="27"
        height="33"
        rx="7"
        fill="var(--logo-clay)"
        transform="rotate(-5 54.5 47.5)"
      />
    </svg>
  )
}

