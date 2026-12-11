// Aceternity UI Spotlight, styled with the desktop app's CSS.
// https://ui.aceternity.com/components/spotlight
export function Spotlight({ fill }) {
  return (
    <svg className="aceternity-spotlight" xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 3787 2842" fill="none" focusable="false">
      <g filter="url(#discover-spotlight-blur)">
        <ellipse cx="1924.71" cy="273.501" rx="1924.71" ry="273.501"
          transform="matrix(-0.822377 -0.568943 -0.568943 0.822377 3631.88 2291.09)"
          fill={fill} fillOpacity="0.21" />
      </g>
      <defs>
        <filter id="discover-spotlight-blur" x="0.860352" y="0.838989"
          width="3785.16" height="2840.26" filterUnits="userSpaceOnUse"
          colorInterpolationFilters="sRGB">
          <feGaussianBlur stdDeviation="151" />
        </filter>
      </defs>
    </svg>
  );
}
