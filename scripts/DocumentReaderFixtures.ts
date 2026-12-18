export function mixedPdf() {
  const pages = 32;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => 4 + 2 * i + " 0 R").join(" ")}] /Count ${pages} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (let n = 1; n <= pages; n++) {
    const layer = n === 31 ? "" : `BT /F1 10 Tf 8 30 Td (PAGE_${n}_TOKEN) Tj ET`;
    const stream =
      layer + (n >= 31 ? "\nq 20 0 0 20 0 0 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID FF0000> EI Q" : "");
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 60] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + (n - 1) * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
    );
  }
  const offsets = ["0000000000 65535 f "];
  let raw = "%PDF-1.4\n";
  for (let i = 0; i < objects.length; i++) {
    offsets.push(String(raw.length).padStart(10, "0") + " 00000 n ");
    raw += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  return (
    raw +
    `xref\n0 ${offsets.length}\n${offsets.join("\n")}\ntrailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${raw.length}\n%%EOF\n`
  );
}
