import type { HostQuestion, HostQuestionResponse } from "@codexhost/harness-adapter";
import { parseFragment, type DefaultTreeAdapterTypes as Html } from "parse5";

type Element = Html.Element;
export type OmpFormData = Record<string, string | string[] | boolean>;

export interface OmpForm {
  questions: HostQuestion[];
  decode(answers: HostQuestionResponse["answers"]): OmpFormData | null;
}

function attr(node: Element, name: string) {
  return node.attrs.find((attribute) => attribute.name === name)?.value;
}

// Parse inertly. Neither markup nor resource URLs cross the Host Question boundary.
function* descendants(root: Html.ParentNode, textOnly = false) {
  const stack = [...root.childNodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if ("tagName" in node) {
      if (["script", "style", "template", "noscript"].includes(node.tagName)) continue;
      if (textOnly && ["input", "textarea", "select"].includes(node.tagName)) continue;
      for (let i = node.childNodes.length - 1; i >= 0; --i) stack.push(node.childNodes[i]!);
    }
    yield node;
  }
}

function text(root: Element) {
  const parts: string[] = [];
  for (const node of descendants(root, true)) {
    if ("value" in node) parts.push(node.value);
    if ("tagName" in node && node.tagName === "img") parts.push(attr(node, "alt") ?? "");
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim();
}

function* elements(root: Html.ParentNode) {
  for (const node of descendants(root)) if ("tagName" in node) yield node;
}

function formRoot(html: string) {
  const fragment = parseFragment(html);
  for (const node of elements(fragment)) if (node.tagName === "form") return node;
  return fragment;
}

function ancestor(node: Element, tag: string) {
  for (let parent = node.parentNode; parent && "tagName" in parent; parent = parent.parentNode) {
    if (parent.tagName === tag) return parent;
  }
}

export function parseOmpForm(html: string): OmpForm | null {
  const nodes = elements(formRoot(html));
  const labels = new Map<string, string>();
  const fields = new Map<string, { controls: Element[]; context: string }>();
  const context: string[] = [];
  for (const node of nodes) {
    const tag = node.tagName;
    if (tag === "label") {
      const target = attr(node, "for");
      if (target) labels.set(target, text(node));
    } else if (/^(p|legend|h[1-6]|li|pre|tr)$/u.test(tag) && !ancestor(node, "card")) {
      const line = text(node);
      if (line) context.push(line);
    }
    if (!["input", "select", "textarea", "card"].includes(tag)) continue;
    const name = attr(node, "name");
    if (!name || ancestor(node, "card")) continue;
    const type = attr(node, "type")?.toLowerCase();
    // OMP restores hidden fields itself. The Host cannot present secret inputs safely.
    if (type === "password") return null;
    if (type && ["hidden", "button", "file", "image", "submit", "reset"].includes(type)) continue;
    const existing = fields.get(name);
    if (existing) {
      if (
        (type !== "radio" && type !== "checkbox") ||
        attr(existing.controls[0]!, "type")?.toLowerCase() !== type
      )
        return null;
      existing.controls.push(node);
    } else {
      fields.set(name, { controls: [node], context: context.join("\n") });
      context.length = 0;
    }
  }

  function label(node: Element) {
    const wrapper = ancestor(node, "label");
    return (
      (wrapper && text(wrapper)) ||
      labels.get(attr(node, "id") ?? "") ||
      attr(node, "aria-label") ||
      attr(node, "title") ||
      ""
    );
  }

  const questions: HostQuestion[] = [];
  const bindings: { name: string; card: boolean; disabled?: Set<string> }[] = [];
  for (const [name, { controls, context }] of fields) {
    const control = controls[0]!;
    const tag = control.tagName;
    const type = attr(control, "type")?.toLowerCase();
    const group = type === "checkbox" || type === "radio";
    // Native names can be arbitrary object keys. Keep them out of Host answer dictionaries.
    const id = `field-${questions.length}`;
    const caption = tag === "card" ? text(control) : group ? "" : label(control);
    const prompt =
      [context, caption].filter(Boolean).join("\n") ||
      (group && controls.length === 1 && label(control)) ||
      name;
    const optional = !controls.some((node) => attr(node, "required") !== undefined);
    const binding = { name, card: tag === "card" };
    if (tag === "card") {
      const deck = ancestor(control, "booldeck");
      bindings.push(binding);
      questions.push({
        id,
        prompt,
        type: "choice",
        multiple: false,
        optional: true,
        allowOther: false,
        options: [
          { value: "true", label: (deck && attr(deck, "yes")) || "Yes" },
          { value: "false", label: (deck && attr(deck, "no")) || "No" },
        ],
      });
    } else if (group || tag === "select") {
      const choices = group
        ? controls
        : [...elements(control)].filter((node) => node.tagName === "option");
      const multiple =
        choices.length > 1 && (type === "checkbox" || attr(control, "multiple") !== undefined);
      const options: Extract<HostQuestion, { type: "choice" }>["options"] = [];
      const used = new Set<string>();
      const blocked = new Set<string>();
      let allowOther = group && choices.length > 1;
      for (const choice of choices) {
        const title = group ? label(choice) : text(choice);
        const value = attr(choice, "value") ?? (group ? "on" : title);
        if (/^other\b/iu.test(title)) allowOther = false;
        if (attr(choice, "disabled") !== undefined) {
          blocked.add(value);
          continue;
        }
        if (!value.trim()) continue;
        const base = title || value;
        let display = base;
        for (let n = 2; used.has(display); n++) display = `${base} (${n})`;
        used.add(display);
        const checked = attr(choice, group ? "checked" : "selected") !== undefined;
        options.push({ value, label: display, ...(checked ? { description: "Default" } : {}) });
      }
      if (!options.length) return null;
      bindings.push({ ...binding, disabled: blocked });
      questions.push({ id, prompt, type: "choice", options, multiple, optional, allowOther });
    } else {
      bindings.push(binding);
      const multiline = tag === "textarea";
      const prefill = multiline
        ? control.childNodes.map((child) => ("value" in child ? child.value : "")).join("")
        : attr(control, "value");
      const placeholder = attr(control, "placeholder");
      questions.push({
        id,
        prompt,
        type: "text",
        multiline,
        optional,
        secret: false,
        ...(placeholder ? { placeholder } : {}),
        ...(prefill ? { prefill } : {}),
      });
    }
  }

  function decode(answers: HostQuestionResponse["answers"]): OmpFormData | null {
    const data: OmpFormData = Object.create(null);
    for (const [index, question] of questions.entries()) {
      const values = answers[question.id];
      if (!values?.length) continue;
      const { name, card, disabled } = bindings[index]!;
      if (question.type === "choice" && question.allowOther) {
        let other = false;
        for (const value of values) {
          if (question.options.some((option) => option.value === value)) continue;
          if (other || disabled?.has(value)) return null;
          other = true;
        }
      }
      if (values.length > 1 && new Set(values).size !== values.length) return null;
      if (card) data[name] = values[0] === "true";
      else if (question.type === "choice" && question.multiple) data[name] = values;
      else data[name] = values[0]!;
    }
    return data;
  }
  return questions.length ? { questions, decode } : null;
}
