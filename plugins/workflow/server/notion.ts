import { readFileSync } from "node:fs";

const API = "https://api.notion.com/v1";
const VERSION = "2025-09-03";
// paseo-setup writes the integration token here. It is not in the environment.
const TOKEN_FILE = "/tmp/paseo-secrets/notion-token";

export type RowValues = Record<string, string | number | boolean | null>;

function token(): string | null {
  try {
    return readFileSync(TOKEN_FILE, "utf8").trim() || null;
  } catch {
    return null;
  }
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<any> {
  const secret = token();
  if (!secret) throw new Error("No Notion token");
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      "Notion-Version": VERSION,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (!response.ok)
    throw new Error(`Notion ${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

export function pageIdFromUrl(url: string): string | null {
  const match = url.replace(/-/g, "").match(/([0-9a-f]{32})(?:\?|$|#)/i);
  return match ? match[1] : null;
}

export class Roadmap {
  private schema: Promise<Record<string, string>> | null = null;
  private readonly dataSourceId: string;

  constructor(dataSourceId: string) {
    this.dataSourceId = dataSourceId;
  }

  enabled(): boolean {
    return token() !== null;
  }

  private types(): Promise<Record<string, string>> {
    this.schema ??= call("GET", `/data_sources/${this.dataSourceId}`)
      .then((source) => {
        const out: Record<string, string> = {};
        for (const [name, property] of Object.entries<any>(source.properties ?? {}))
          out[name] = property.type;
        return out;
      })
      .catch((error) => {
        this.schema = null;
        throw error;
      });
    return this.schema;
  }

  // Converts plain values to Notion property values by the property type.
  // A property that the data source does not have is dropped.
  private async properties(values: RowValues): Promise<Record<string, unknown>> {
    const types = await this.types();
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(values)) {
      const type = types[name];
      if (!type) continue;
      const text = value === null ? "" : String(value);
      switch (type) {
        case "title":
          out[name] = { title: [{ text: { content: text.slice(0, 2000) } }] };
          break;
        case "rich_text":
          out[name] = { rich_text: text ? [{ text: { content: text.slice(0, 2000) } }] : [] };
          break;
        case "select":
          out[name] = { select: text ? { name: text } : null };
          break;
        case "status":
          out[name] = { status: text ? { name: text } : null };
          break;
        case "number":
          out[name] = { number: value === null ? null : Number(value) };
          break;
        case "checkbox":
          out[name] = { checkbox: Boolean(value) };
          break;
        case "url":
          out[name] = { url: text || null };
          break;
      }
    }
    return out;
  }

  async create(values: RowValues, body: string): Promise<{ id: string; url: string }> {
    const page = await call("POST", "/pages", {
      parent: { type: "data_source_id", data_source_id: this.dataSourceId },
      properties: await this.properties(values),
      children: paragraphs(body),
    });
    return { id: page.id, url: page.url };
  }

  async update(pageId: string, values: RowValues): Promise<void> {
    await call("PATCH", `/pages/${pageId}`, { properties: await this.properties(values) });
  }

  async read(pageId: string): Promise<{ url: string; title: string; text: string }> {
    const page = await call("GET", `/pages/${pageId}`);
    let title = "";
    for (const property of Object.values<any>(page.properties ?? {})) {
      if (property.type === "title") title = property.title.map((t: any) => t.plain_text).join("");
    }
    const blocks = await call("GET", `/blocks/${pageId}/children?page_size=100`);
    const lines: string[] = [];
    for (const block of blocks.results ?? []) {
      const rich = block[block.type]?.rich_text;
      if (Array.isArray(rich)) lines.push(rich.map((t: any) => t.plain_text).join(""));
    }
    return { url: page.url, title, text: lines.join("\n").trim() };
  }

  async append(pageId: string, heading: string, body: string): Promise<void> {
    await call("PATCH", `/blocks/${pageId}/children`, {
      children: [
        {
          object: "block",
          type: "heading_3",
          heading_3: { rich_text: [{ text: { content: heading } }] },
        },
        ...paragraphs(body),
      ],
    });
  }
}

// Notion limits a text object to 2000 characters and a request to 100 blocks.
function paragraphs(text: string): unknown[] {
  const blocks: unknown[] = [];
  for (const part of text.split(/\n{2,}/)) {
    for (let i = 0; i < part.length && blocks.length < 90; i += 2000) {
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: { rich_text: [{ text: { content: part.slice(i, i + 2000) } }] },
      });
    }
  }
  return blocks;
}
