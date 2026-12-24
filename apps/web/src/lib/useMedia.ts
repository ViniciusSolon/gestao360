import { useEffect, useState } from 'react';

/** Acompanha uma media query (ex.: '(max-width: 860px)'). */
export function useMedia(query: string) {
  const [match, setMatch] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** Mesmo ponto de quebra do CSS (styles.css: "Celular e tablet em pé"). */
export const MOBILE_QUERY = '(max-width: 860px)';
export const useIsMobile = () => useMedia(MOBILE_QUERY);
