/**
 * Embedded original W-Flow SVG brand assets served directly by apps/ops-console
 * so the compiled production server has zero runtime filesystem dependencies
 * and complies with strict CSP (`img-src 'self'`).
 */

export const WFLOW_SYMBOL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="W-Flow symbol">
  <defs>
    <linearGradient id="wf-flow" x1="8" y1="12" x2="56" y2="52" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#16C7B0" />
      <stop offset="100%" stop-color="#65D9B2" />
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="14" fill="#101B2D" stroke="#223756" stroke-width="2" />
  <path d="M13 18 L22 46 L32 26 L42 46 L51 18" fill="none" stroke="url(#wf-flow)" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round" />
  <path d="M22 46 L32 39 L42 46" fill="none" stroke="#16C7B0" stroke-opacity="0.35" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="13" cy="18" r="3.2" fill="#65D9B2" />
  <circle cx="32" cy="26" r="3.6" fill="#E7B65C" />
  <circle cx="51" cy="18" r="3.2" fill="#16C7B0" />
</svg>
`;

export const WFLOW_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" role="img" aria-label="W-Flow favicon">
  <rect x="1" y="1" width="30" height="30" rx="7" fill="#101B2D" stroke="#223756" stroke-width="1.5" />
  <path d="M6.5 9 L11 23 L16 13 L21 23 L25.5 9" fill="none" stroke="#16C7B0" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="16" cy="13" r="2.1" fill="#E7B65C" />
  <circle cx="6.5" cy="9" r="1.7" fill="#65D9B2" />
  <circle cx="25.5" cy="9" r="1.7" fill="#16C7B0" />
</svg>
`;
