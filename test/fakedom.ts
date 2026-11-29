// A very small fake DOM, enough to run the front-end scripts under Node and look at what they render.
import assert from 'node:assert/strict';

export class FakeNode {}
export class FakeText extends FakeNode { data: string; parent: FakeEl | null = null; constructor(d: string) { super(); this.data = d; } get textContent() { return this.data; } }
export class FakeEl extends FakeNode {
  tag: string; children: FakeNode[] = []; attrs: Record<string, string> = {}; listeners: Record<string, Function[]> = {};
  className = ''; hidden = false; checked = false; disabled = false; type = ''; parent: FakeEl | null = null;
  constructor(tag: string) { super(); this.tag = tag; }
  append(...kids: FakeNode[]) { for (const k of kids) { (k as any).parent = this; this.children.push(k); } }
  private _value: string | null = null;
  // Like a real <select>, an unset value is the selected (else the first) option's value.
  get value(): string {
    if (this._value !== null) return this._value;
    if (this.tag === 'select') {
      const opts = this.all().filter((e) => e.tag === 'option');
      const pick = opts.find((o) => (o as any).selected === true) ?? opts[0];
      return pick ? pick.value : '';
    }
    return '';
  }
  set value(v: string) { this._value = String(v); }
  replaceWith(node: FakeNode) {
    const p = this.parent;
    if (!p) return;
    p.children = p.children.map((c) => (c === this ? node : c));
    (node as any).parent = p;
  }
  get firstChild() { return this.children[0] ?? null; }
  removeChild(c: FakeNode) { this.children = this.children.filter((x) => x !== c); return c; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; if (k === 'hidden') this.hidden = true; } // the hidden attribute reflects the property
  focus() {}
  addEventListener(t: string, f: Function) { (this.listeners[t] ??= []).push(f); }
  get textContent(): string { return this.children.map((c: any) => c.textContent).join(' '); }
  set textContent(v: string) { const t = new FakeText(String(v)); t.parent = this; this.children = [t]; }
  all(): FakeEl[] { return [this, ...this.children.flatMap((c) => (c instanceof FakeEl ? c.all() : []))]; }
  async fire(type: string) { for (const f of this.listeners[type] ?? []) await f({ currentTarget: this, target: this }); }
}
export const plain = (x: unknown) => JSON.parse(JSON.stringify(x)); // objects made inside the vm have another prototype
export const text = (el: FakeEl) => el.textContent.replace(/\s+/g, ' ').trim();
export const button = (root: FakeEl, label: string) => {
  const b = root.all().find((e) => e.tag === 'button' && text(e) === label);
  assert.ok(b, `button "${label}" not found in: ${text(root)}`);
  return b!;
};
export const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

