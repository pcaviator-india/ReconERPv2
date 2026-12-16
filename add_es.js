const fs = require("fs");
let content = fs.readFileSync("frontend/js/i18n.js", "utf8");

// Find the end of translations.es
const esEnd = content.lastIndexOf("notif_empty: \"No hay notificaciones\"");
if (esEnd >= 0) {
  const closingIdx = content.indexOf("\r\n  };\r\n", esEnd);
  if (closingIdx >= 0) {
    const spanishKeys = "    lbl_quote_note: \"Nota de Cotización\",\\r\n    quote_note_placeholder: \"Escribe @ para referenciar un ítem (GEO, P/N, descripción)…\",\\r\n    quote_note_suggest_no_results: \"No hay ítems que coincidan\",\\r\n";
    content = content.substring(0, closingIdx) + spanishKeys + content.substring(closingIdx);
    fs.writeFileSync("frontend/js/i18n.js", content, "utf8");
    console.log("Spanish translations added successfully");
  } else {
    console.log("Could not find closing of es object");
  }
} else {
  console.log("notif_empty not found");
}
