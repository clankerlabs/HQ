// src/chat/markdown.tsx -- a message body, drawn from chat-view.ts's parse.
//
// Every block and span is a React element built from text: no HTML is
// produced from what someone wrote, so nothing in a message can become
// markup. Links are the parser's safe ones only (http, https, mailto) and
// open in a new tab. Prose is sans; code, mentions and ids are mono.

import { useMemo } from "react";
import { Check, Copy } from "lucide-react";

import { cn } from "@clankerlabs/common/ui";
import { useCopy } from "@/app/hooks.ts";
import { markdown, type Block, type Span } from "@/chat/chat-view.ts";
import { CHAT } from "@/copy/index.ts";

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function Spans({
  spans,
  me,
}: {
  spans: Span[];
  me: string | null | undefined;
}) {
  return spans.map((s, i) => {
    if (s.type === "code")
      return (
        <code
          key={i}
          className="rounded-(--radius-inline) border border-border bg-code px-1 font-mono text-[0.85em]"
        >
          {s.text}
        </code>
      );
    if (s.type === "bold")
      return (
        <strong key={i} className="font-semibold text-foreground">
          {s.text}
        </strong>
      );
    if (s.type === "italic") return <em key={i}>{s.text}</em>;
    if (s.type === "link") {
      return (
        <a
          key={i}
          href={s.href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2 break-all"
        >
          {s.text}
        </a>
      );
    }
    if (s.type === "mention") {
      // `me` is my handle: a mention of me stands out from the rest.
      const mine =
        !!me && String(s.id).toLowerCase() === String(me).toLowerCase();
      return (
        <span
          key={i}
          data-testid="mention"
          className={cn(
            "rounded-(--radius-inline) px-0.5 font-mono text-[0.9em] font-semibold",
            mine
              ? "bg-primary text-primary-foreground"
              : "bg-primary/15 text-primary",
          )}
        >
          {s.text}
        </span>
      );
    }
    return <span key={i}>{s.text}</span>;
  });
}

function CodeBlock({ block }: { block: Extract<Block, { type: "code" }> }) {
  const [copied, copyText] = useCopy();
  const copy = () => copyText(block.text);
  return (
    <div className="my-1 rounded-(--radius-control) border border-border bg-code text-foreground">
      <div className="flex items-center justify-between border-b border-border meta px-3 py-1 text-muted-foreground">
        <span>{block.lang || "code"}</span>
        <button
          type="button"
          onClick={copy}
          className="tap flex items-center gap-1 hover:text-foreground"
          aria-label="Copy"
        >
          {copied ? (
            <Check className="size-3.5 text-success" />
          ) : (
            <Copy className="size-3.5" />
          )}
          {copied ? CHAT.copied : CHAT.copy}
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-[12.5px] leading-5">
        <code>{block.text}</code>
      </pre>
    </div>
  );
}

interface Props {
  text: string;
  me?: string | null;
  muted?: boolean;
  testID?: string;
  className?: string;
}

export function Markdown({ text, me, muted, testID, className }: Props) {
  // Parsed once per text: a streaming answer re-renders its timeline often.
  const blocks: Block[] = useMemo(() => markdown(text), [text]);
  return (
    <div
      data-testid={testID}
      className={cn(
        "flex min-w-0 flex-col gap-1.5 text-[15px] leading-[1.45] text-body break-words [overflow-wrap:anywhere]",
        muted && "opacity-50",
        className,
      )}
    >
      {blocks.map((b, i) => {
        if (b.type === "code") return <CodeBlock key={i} block={b} />;
        if (b.type === "heading") {
          const H = HEADINGS[b.level - 1] ?? "h6";
          return (
            <H
              key={i}
              className={cn(
                "mt-1 font-semibold text-foreground",
                b.level === 1
                  ? "text-lg"
                  : b.level === 2
                    ? "text-base"
                    : "text-[15px]",
              )}
            >
              <Spans spans={b.spans} me={me} />
            </H>
          );
        }
        if (b.type === "quote") {
          return (
            <blockquote
              key={i}
              className="border-l-2 border-rule/70 pl-2 whitespace-pre-wrap text-subtle-foreground"
            >
              <Spans spans={b.spans} me={me} />
            </blockquote>
          );
        }
        if (b.type === "list") {
          const List = b.ordered ? "ol" : "ul";
          return (
            <List
              key={i}
              className={cn(
                "flex flex-col gap-0.5 pl-5 marker:text-dim",
                b.ordered ? "list-decimal marker:font-mono" : "list-[square]",
              )}
            >
              {b.items.map((item, j) => (
                <li key={j} className="whitespace-pre-wrap">
                  <Spans spans={item} me={me} />
                </li>
              ))}
            </List>
          );
        }
        return (
          <p key={i} className="whitespace-pre-wrap">
            <Spans spans={b.spans} me={me} />
          </p>
        );
      })}
    </div>
  );
}
