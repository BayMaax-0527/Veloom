// The preview can read complete members of the elements dictionary. Never
// repair a truncated value, guess a prop, or run this prefix as a surface.
export function surfacePrefix(code: string) {
  if (code.length > 128 * 1024) return;
  let depth = 0;
  let quoted = false;
  let last = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === "{" || ch === "[") {
      if (++depth > 24) return;
    } else if (ch === "}" || ch === "]") {
      if (--depth < 0) return;
      if (depth === 2 && ch === "}") last = i + 1;
      if (!depth) return code;
    }
  }
  if (last) return code.slice(0, last) + "}}";
}

// Loomi verifies the final answer and its evidence before revealing any data.
// Only a bounded, content-free progress indicator may cross that boundary.
export function surfaceProgress() {
  let tail = "";
  let inside = false;
  let length = 0;
  return (chunk: string) => {
    const text = tail + chunk;
    const wasInside = inside;
    let bodyToCheck = text;
    if (!inside) {
      const fence = /(?:^|\n) {0,3}(?:\x60{3}|~{3})veloom-ui[ \t]*\r?\n/i.exec(text);
      if (!fence) {
        tail = text.slice(-40);
        return;
      }
      inside = true;
      bodyToCheck = text.slice(fence.index + fence[0].length);
      length = bodyToCheck.length;
    } else length += chunk.length;
    tail = text.slice(-40);
    const closeRe = wasInside ? /\n(?:\x60{3}|~{3})(?:\s|$)/ : /(?:^|\n)(?:\x60{3}|~{3})(?:\s|$)/;
    if (closeRe.test(bodyToCheck) || length > 128 * 1024) {
      inside = false;
      tail = "";
      length = 0;
      return "正在核对交互面板";
    }
    return length < 256
      ? "正在生成交互面板"
      : "正在生成交互面板 · 已接收 " + Math.floor(length / 256) * 256 + " 字符";
  };
}

// Keep closed, top-level interactive blocks in the reply. A fence shown inside
// another code example is not an interactive block. Long plain answers remain documents.
export function hasInlineSurface(answer: string) {
  if (answer.length > 256 * 1024) return false;
  let fence = "";
  let inline = false;
  for (const line of answer.split(/\r?\n/)) {
    const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1];
    const info = match[2].trim();
    if (!fence) {
      fence = marker;
      inline = /^veloom-(?:ui|chart|app)(?:\s|$)/i.test(info);
    } else if (!info && marker.startsWith(fence)) {
      if (inline) return true;
      fence = "";
    }
  }
  return false;
}
