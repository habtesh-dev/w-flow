/**
 * Embedded original W-Flow SVG brand assets served directly by apps/ops-console
 * so the compiled production server has zero runtime filesystem dependencies
 * and complies with strict CSP (`img-src 'self'`).
 */

export const WFLOW_SYMBOL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="W-Flow symbol">
  <defs>
    <linearGradient id="wf-bg" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#15243C" />
      <stop offset="100%" stop-color="#101B2D" />
    </linearGradient>
    <linearGradient id="wf-flow" x1="14" y1="20" x2="50" y2="45" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#65D9B2" />
      <stop offset="55%" stop-color="#16C7B0" />
      <stop offset="100%" stop-color="#16C7B0" />
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="url(#wf-bg)" stroke="#223756" stroke-width="1.5" />
  <path d="M22.5 45 L32 37.5 L41.5 45" fill="none" stroke="#16C7B0" stroke-opacity="0.28" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  <path d="M14 20 L22.5 45 L32 25.5 L41.5 45 L50 20" fill="none" stroke="url(#wf-flow)" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="14" cy="20" r="4.5" fill="#101B2D" />
  <circle cx="14" cy="20" r="2.7" fill="#65D9B2" />
  <circle cx="32" cy="25.5" r="5" fill="#101B2D" />
  <circle cx="32" cy="25.5" r="3.1" fill="#E7B65C" />
  <circle cx="50" cy="20" r="4.5" fill="#101B2D" />
  <circle cx="50" cy="20" r="2.7" fill="#16C7B0" />
</svg>
`;

export const WFLOW_HORIZONTAL_LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 264 64" width="264" height="64" role="img" aria-label="W-Flow horizontal logo">
  <defs>
    <linearGradient id="wf-bg-h" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#15243C" />
      <stop offset="100%" stop-color="#101B2D" />
    </linearGradient>
    <linearGradient id="wf-flow-h" x1="14" y1="20" x2="50" y2="45" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#65D9B2" />
      <stop offset="55%" stop-color="#16C7B0" />
      <stop offset="100%" stop-color="#16C7B0" />
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="60" height="60" rx="13" fill="url(#wf-bg-h)" stroke="#223756" stroke-width="1.5" />
  <path d="M22.5 45 L32 37.5 L41.5 45" fill="none" stroke="#16C7B0" stroke-opacity="0.28" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
  <path d="M14 20 L22.5 45 L32 25.5 L41.5 45 L50 20" fill="none" stroke="url(#wf-flow-h)" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="14" cy="20" r="4.5" fill="#101B2D" />
  <circle cx="14" cy="20" r="2.7" fill="#65D9B2" />
  <circle cx="32" cy="25.5" r="5" fill="#101B2D" />
  <circle cx="32" cy="25.5" r="3.1" fill="#E7B65C" />
  <circle cx="50" cy="20" r="4.5" fill="#101B2D" />
  <circle cx="50" cy="20" r="2.7" fill="#16C7B0" />
  <text x="78" y="33" fill="#F1F5F9" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif" font-size="24" font-weight="700" letter-spacing="-0.6">W-Flow</text>
  <text x="79" y="50" fill="#8EA5C4" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif" font-size="10" font-weight="600" letter-spacing="1.6">DEPOSIT INFRASTRUCTURE</text>
</svg>
`;

export const WFLOW_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" role="img" aria-label="W-Flow favicon">
  <rect x="1" y="1" width="30" height="30" rx="7" fill="#101B2D" stroke="#223756" stroke-width="1.25" />
  <path d="M7 10 L11.2 22.5 L16 12.8 L20.8 22.5 L25 10" fill="none" stroke="#16C7B0" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round" />
  <circle cx="7" cy="10" r="2.4" fill="#101B2D" />
  <circle cx="7" cy="10" r="1.5" fill="#65D9B2" />
  <circle cx="16" cy="12.8" r="2.7" fill="#101B2D" />
  <circle cx="16" cy="12.8" r="1.75" fill="#E7B65C" />
  <circle cx="25" cy="10" r="2.4" fill="#101B2D" />
  <circle cx="25" cy="10" r="1.5" fill="#16C7B0" />
</svg>
`;
