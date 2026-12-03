/** Celular ou tablet (toque como entrada principal) ou tela estreita demais para o editor de fluxos. */
export const isMobileDevice = () => window.matchMedia('(max-width: 767px), (hover: none) and (pointer: coarse)').matches;
