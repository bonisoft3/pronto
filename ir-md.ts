/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// Use the composed document and the same card payload as the browser.
import { parseHTML } from "npm:linkedom@0.18.4";

type Payload = {
  cards: Record<string, string>;
  neighbourhoods: Record<string, string>;
  appNeighbourhood: string | null;
};

function fence(value: string, language = "") {
  const ticks = "`".repeat(Math.max(3, ...Array.from(value.matchAll(/`+/g), m => m[0].length + 1)));
  return `\n\n${ticks}${language}\n${value.replace(/^\n|\n$/g, "")}\n${ticks}\n\n`;
}

function fieldTree(el: Element, depth = 0): string[] {
  const lines: string[] = [];
  for (const child of el.children) {
    if (child.matches(".jl")) lines.push("  ".repeat(depth) + child.textContent?.trim());
    if (child.localName === "details") {
      const summary = child.querySelector(":scope > summary");
      if (summary) lines.push("  ".repeat(depth) + summary.textContent?.trim());
      lines.push(...fieldTree(child, depth + 1));
    }
  }
  return lines;
}

function escapeText(s: string) {
  return s.replace(/\s+/g, " ").replace(/([\\`*_\[\]<>])/g, "\\$1");
}

function destination(url: string) {
  return url.replace(/[<>\\\s]/g, encodeURIComponent);
}

function markdown(node: Node, source: string): string {
  if (node.nodeType === 3) return escapeText(node.textContent ?? "");
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const tag = el.localName;
  const text = () => el.textContent ?? "";
  const children = () => Array.from(el.childNodes, n => markdown(n, source)).join("");
  const block = (s: string) => s.trim() ? "\n\n" + s.trim() + "\n\n" : "";
  if (["head", "style", "template", "link"].includes(tag)) return "";
  if (tag === "script" && !el.getAttribute("type")?.endsWith("json")) return "";
  const attr = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  let prefix = el.id ? `<a id="${attr(el.id)}"></a>` : "";
  if (el.hasAttribute("data-kind")) {
    const meta = ["data-kind", "data-of"].filter(k => el.hasAttribute(k)).map(k => `${k}="${attr(el.getAttribute(k)!)}"`).join(" ");
    prefix += `<!-- ${meta.replaceAll("--", "&#45;&#45;")} -->`;
  }
  function body(): string {
    if (el.classList.contains("jt")) return fence(fieldTree(el).join("\n"));
    if (el.matches(".chip, .fname, .lbl")) return children() + " ";
    if (el.classList.contains("mermaid")) return fence(text(), "mermaid");
    if (/^h[1-6]$/.test(tag)) return block("#".repeat(Number(tag[1])) + " " + children().trim());
    switch (tag) {
      case "script": return fence(text(), "json");
      case "pre": return fence(text(), (el.firstElementChild?.className || el.className).match(/(?:^|\s)language-([\w-]+)/)?.[1]);
      case "code": {
        const value = text().replace(/\r?\n/g, " ");
        const ticks = "`".repeat(Math.max(1, ...Array.from(value.matchAll(/`+/g), m => m[0].length + 1)));
        const pad = /^`|`$/.test(value) || (/^ .* $/.test(value) && value.trim() !== "") ? " " : "";
        return ticks + pad + value + pad + ticks;
      }
      case "svg": {
        const id = el.closest("[id]")?.id;
        return `[Diagram](<${source}${id ? "#" + encodeURIComponent(id) : ""}>)`;
      }
      case "img": return `![${escapeText(el.getAttribute("alt") ?? "")}](<${destination(el.getAttribute("src") ?? "")}>)`;
      case "a": return el.hasAttribute("href") ? `[${children()}](<${destination(el.getAttribute("href")!)}>)` : children();
      case "strong": case "b": return "**" + children() + "**";
      case "em": case "i": return "*" + children() + "*";
      case "br": return "  \n";
      case "details": {
        const summary = el.querySelector(":scope > summary");
        const rest = Array.from(el.childNodes).filter(n => n !== summary).map(n => markdown(n, source)).join("");
        return block(`<details><summary>${attr(summary?.textContent ?? "Details")}</summary>\n\n${rest.trim()}\n\n</details>`);
      }
      case "ul": case "ol":
        return block(Array.from(el.children).filter(n => n.localName === "li").map((li, i) => {
          const mark = tag === "ol" ? `${i + 1}. ` : "- ";
          return mark + markdown(li, source).trim().replace(/\n(?=[^\n])/g, "\n" + " ".repeat(mark.length));
        }).join("\n"));
      case "table": {
        const trs = Array.from(el.querySelectorAll("tr")).filter(tr => tr.closest("table") === el);
        const rows = trs.map(tr => Array.from(tr.children, td =>
          markdown(td, source).trim().replace(/\|/g, "\\|").replace(/\s+/g, " ")));
        if (!rows.length) return "";
        if (!trs[0].querySelector("th")) rows.unshift(rows[0].map(() => ""));
        rows.splice(1, 0, rows[0].map(() => "---"));
        return block(rows.map(r => "| " + r.join(" | ") + " |").join("\n"));
      }
      case "p": case "div": case "section": case "article": case "figure": case "figcaption":
        return block(children());
      default: return children();
    }
  }
  return prefix + body();
}

export function irMarkdown(html: string, source: string, payload: Payload): string {
  const { document } = parseHTML(html);
  for (const el of document.querySelectorAll("[data-kind][id]")) {
    const kind = el.getAttribute("data-kind");
    const items = kind === "entity" ? payload.cards : kind === "screen" ? payload.neighbourhoods : undefined;
    if (!items || !Object.hasOwn(items, el.id)) continue;
    const first = el.firstElementChild;
    if (first && /^h[1-6]$/.test(first.localName)) first.insertAdjacentHTML("afterend", items[el.id]);
    else el.insertAdjacentHTML("afterbegin", items[el.id]);
  }
  if (payload.appNeighbourhood) document.querySelector('[data-kind="screen"]')?.insertAdjacentHTML("beforebegin", payload.appNeighbourhood);
  const filename = source.split("/").pop()!;
  const content = Array.from(document.childNodes, n => markdown(n, encodeURIComponent(filename))).join("").trim();
  const label = source.replaceAll("--", "&#45;&#45;").replaceAll(">", "&gt;");
  return `<!-- generated by pronto from ${label}: do not edit, edit ${label} -->\n\n${content}\n`;
}
