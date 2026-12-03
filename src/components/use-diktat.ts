"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Diktat über das Mikrofon des Browsers (Chrome/Safari, Deutsch).
 * Geht nur in einer sicheren Umgebung (http://localhost oder https) –
 * sonst bleibt das Mac-Diktat (2× Fn-Taste) im Textfeld.
 */
export function useDiktat(anhaengen: (text: string) => void) {
  const [laeuft, setLaeuft] = useState(false);
  const [moeglich, setMoeglich] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rec = useRef<any>(null);
  const ziel = useRef(anhaengen);
  ziel.current = anhaengen;

  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    setMoeglich(Boolean(w.SpeechRecognition || w.webkitSpeechRecognition) && window.isSecureContext);
    return () => rec.current?.stop();
  }, []);

  const start = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    const R = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!R) return;
    const r = new R();
    r.lang = "de-DE";
    r.continuous = true;
    r.interimResults = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    r.onresult = (ev: any) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) ziel.current(String(ev.results[i][0].transcript).trim());
      }
    };
    r.onend = () => setLaeuft(false);
    r.onerror = () => setLaeuft(false);
    rec.current = r;
    r.start();
    setLaeuft(true);
  };
  const stopp = () => rec.current?.stop();
  return { laeuft, moeglich, start, stopp };
}
