import { maybeAutoSync } from "./server/services/lexware-autopilot";

// Auf dem Mac (dauerhaft laufender Server) gleicht das ERP Lexware alle
// 15 Minuten im Hintergrund ab. Auf Vercel (Serverless) nicht.
if (!process.env.VERCEL) {
  const tick = () => {
    maybeAutoSync().catch(() => {
      // Fehler zeigt die Seite „Lexware-Abgleich“ beim nächsten manuellen Abgleich
    });
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 15 * 60_000);
}
