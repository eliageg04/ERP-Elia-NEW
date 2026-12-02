import { maybeAutoSync } from "./server/services/lexware-autopilot";
import { maybeDailyBackup } from "./server/services/backup";

// Auf dem Mac (dauerhaft laufender Server) gleicht das ERP Lexware alle
// 15 Minuten im Hintergrund ab und sichert sich einmal am Tag.
// Auf Vercel (Serverless) nicht.
if (!process.env.VERCEL) {
  const tick = () => {
    maybeAutoSync().catch(() => {
      // Fehler zeigt die Seite „Lexware-Abgleich“ beim nächsten manuellen Abgleich
    });
    // Tägliche Sicherung, auch wenn das ERP an dem Tag nicht geöffnet wird
    maybeDailyBackup().catch(() => undefined);
  };
  setTimeout(tick, 60_000);
  setInterval(tick, 15 * 60_000);
}
