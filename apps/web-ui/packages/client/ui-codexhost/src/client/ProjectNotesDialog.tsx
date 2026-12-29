/** On-demand only. No history input, chat events, persistent client cache, or model calls. */
import { useEffect, useRef, useState } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Modal, SelectField, Textarea } from "@deepseek-ai/dsh-client-ui-primitives";
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  projectNotesApi,
  type NoteSource,
  type ProjectNote,
  type ProjectNotesPage,
} from "./api.ts";
import css from "./ProjectNotesDialog.module.css";

type Props = PropsLocale<"codexhostImport"> & {
  readonly target: NoteSource;
  readonly title: string;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  readonly closeNotes: () => void;
};
type Saved = Omit<ProjectNote, "savedAt">;
type View = "browse" | "edit" | "review";

export default function ProjectNotesDialog({ target, title, choices, closeNotes, t }: Props) {
  const [source, setSource] = useState(target.threadId);
  const [page, setPage] = useState<ProjectNotesPage>();
  const [mode, setMode] = useState<View>("browse");
  const [remove, setRemove] = useState<ProjectNote>();
  const [draft, setDraft] = useState<Saved>(() => ({
    id: "",
    kind: "decision",
    text: "",
  }));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const local = source === target.threadId;
  const label = choices.find((choice) => choice.value === source)?.label;
  const options = choices.map((choice) =>
    choice.value === target.threadId
      ? { ...choice, label: t("projectNotes.thisSource", { title: choice.label }) }
      : choice,
  );
  const kinds = [
    { value: "decision" as const, label: t("projectNotes.decision") },
    { value: "summary" as const, label: t("projectNotes.summary") },
  ];

  useEffect(() => {
    if (label === undefined) closeNotes();
  }, [label, closeNotes]);
  useEffect(
    () => () => {
      request.current?.abort();
    },
    [],
  );

  useEffect(() => {
    const hide = () => {
      if (document.visibilityState !== "hidden") return;
      // Drop anything read from another session. Keep only the user's unsaved draft.
      const active = request.current;
      request.current = null;
      active?.abort();
      setPending(false);
      setPage(undefined);
      setRemove(undefined);
      if (active) {
        setMode("browse");
        setMessage(t("projectNotes.failed"));
      }
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [t]);

  function change(view: View, id = target.threadId) {
    setMode(view);
    setSource(id);
    setRemove(undefined);
    setPage(undefined);
    setMessage("");
  }

  async function run(action: (signal: AbortSignal) => Promise<() => void>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setPage(undefined);
    setMessage("");
    try {
      const show = await action(AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]));
      if (!controller.signal.aborted) show();
    } catch {
      if (!controller.signal.aborted) {
        setRemove(undefined);
        setMode("browse");
        setMessage(t("projectNotes.failed"));
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  const read = (before?: string) =>
    run(async (signal) => {
      const result = await projectNotesApi.list(target, source, signal, before);
      return () => setPage(result);
    });
  const save = () =>
    run(async (signal) => {
      const result = await projectNotesApi.save(
        target,
        { ...draft, text: draft.text.trim() },
        signal,
      );
      if (!result.saved) throw new Error();
      return () => {
        setDraft({ id: "", kind: "decision", text: "" });
        change("browse");
        setMessage(t("projectNotes.saved"));
      };
    });
  const forget = (note: ProjectNote) =>
    run(async (signal) => {
      const result = await projectNotesApi.delete(target, note.id, signal);
      return () => {
        change("browse");
        setMessage(result.deleted ? t("projectNotes.deleted") : t("projectNotes.failed"));
      };
    });
  if (label === undefined) return null;

  const notice = remove
    ? t("projectNotes.confirmDelete")
    : mode === "review"
      ? t("projectNotes.confirmSave")
      : undefined;
  return (
    <Modal
      open
      phoneSidebar
      onClose={closeNotes}
      closeLabel={t("projectNotes.close")}
      title={t("projectNotes.title")}
      description={title}
    >
      <div className={css.body}>
        <p className={css.hint}>{t("projectNotes.policy")}</p>
        {mode === "browse" && !remove ? (
          <>
            <div className={css.field}>
              <span>{t("projectNotes.source")}</span>
              <SelectField
                value={source}
                options={options}
                searchable
                ariaLabel={t("projectNotes.source")}
                onChange={(id) => change("browse", id)}
                disabled={pending}
              />
            </div>
            <div className={css.actions}>
              <Button variant="primary" disabled={pending} onClick={() => void read()}>
                {t("projectNotes.load")}
              </Button>
              <Button variant="outline" disabled={pending} onClick={() => change("edit")}>
                {t("projectNotes.new")}
              </Button>
            </div>
            {page?.items.map((note) => (
              <article key={note.id} className={css.note}>
                <div className={css.row}>
                  <span>
                    {note.kind === "decision"
                      ? t("projectNotes.decision")
                      : t("projectNotes.summary")}
                  </span>
                  <time className={css.hint}>{new Date(note.savedAt).toLocaleString()}</time>
                  {local && (
                    <Button
                      size="sm"
                      onClick={() => {
                        setRemove(note);
                        setPage(undefined);
                      }}
                    >
                      {t("projectNotes.delete")}
                    </Button>
                  )}
                </div>
                <p className={css.text} dir="auto">
                  {note.text}
                </p>
              </article>
            ))}
            {page?.before && (
              <Button variant="outline" onClick={() => void read(page.before)}>
                {t("projectNotes.next")}
              </Button>
            )}
          </>
        ) : (
          <>
            <div className={css.field}>
              <span className={css.hint}>{t("projectNotes.source")}</span>
              <strong dir="auto">{label}</strong>
            </div>
            {notice ? (
              <>
                <div className={css.note}>
                  <span className={css.hint}>
                    {(remove ?? draft).kind === "decision"
                      ? t("projectNotes.decision")
                      : t("projectNotes.summary")}
                  </span>
                  <p className={css.text} dir="auto">
                    {remove?.text ?? draft.text.trim()}
                  </p>
                </div>
                <span>{notice}</span>
                <div className={css.actions}>
                  <Button disabled={pending} onClick={() => change(remove ? "browse" : "edit")}>
                    {remove ? t("projectNotes.cancel") : t("projectNotes.edit")}
                  </Button>
                  {remove ? (
                    <Button
                      disabled={pending}
                      variant="outline"
                      onClick={() => void forget(remove)}
                    >
                      {t("projectNotes.delete")}
                    </Button>
                  ) : (
                    <Button disabled={pending} variant="primary" onClick={() => void save()}>
                      {t("projectNotes.save")}
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <>
                <SelectField
                  value={draft.kind}
                  options={kinds}
                  ariaLabel={t("projectNotes.kind")}
                  onChange={(kind) => setDraft({ ...draft, id: "", kind })}
                />
                <label className={css.field}>
                  {t("projectNotes.note")}
                  <Textarea
                    rows={4}
                    autoFocus
                    maxLength={2000}
                    value={draft.text}
                    dir="auto"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setDraft({ ...draft, id: "", text: event.target.value })}
                  />
                </label>
                <div className={css.actions}>
                  <span className={css.hint}>{draft.text.length} / 2000</span>
                  <Button onClick={() => change("browse")}>{t("projectNotes.read")}</Button>
                  <Button
                    variant="primary"
                    disabled={!draft.text.trim()}
                    onClick={() => {
                      if (!draft.id) setDraft({ ...draft, id: randomUUID() });
                      change("review");
                    }}
                  >
                    {t("projectNotes.review")}
                  </Button>
                </div>
              </>
            )}
          </>
        )}
        <div role="status" className={css.hint}>
          {pending
            ? t("projectNotes.working")
            : page?.items.length === 0
              ? t("projectNotes.empty")
              : message}
        </div>
      </div>
    </Modal>
  );
}
