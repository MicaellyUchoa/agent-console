/** Quick check that a natural-language question finds the right document or tool. */
import { searchKnowledge } from "../knowledge.js";
for (const q of [
  "extrair texto de pdf",
  "comparar dois contratos ignorando aspas curvas",
  "converter docx em html",
  "fluxo de pagamento do checkout",
]) {
  const hits = searchKnowledge(q, 3);
  console.log(`\n"${q}"`);
  if (!hits.length) console.log("   (nada)");
  for (const h of hits) console.log(`   [${h.source}] ${h.title}`);
}
