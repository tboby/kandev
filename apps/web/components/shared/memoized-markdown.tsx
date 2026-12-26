"use client";

import {
  createElement,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import {
  MarkdownFileLinkContext,
  MarkdownTaskContext,
  markdownComponents,
  rehypePlugins,
  remarkPlugins,
  type MarkdownFileLinkContextValue,
} from "@/components/shared/markdown-components";
import { markdownUrlTransform } from "@/lib/markdown/url-transform";
import { ChatMotionSpan, useChatMarkdownMotion } from "./chat-markdown-motion";
import { normalizeCached } from "@/lib/markdown/normalize-cache";

const MAX_RENDER_ENTRIES = 128;
const MAX_RENDER_CHARACTERS = 512_000;
const renderedMarkdown = new Map<string, ReturnType<typeof ReactMarkdown>>();
let renderedCharacters = 0;
let nextComponentSetId = 0;
const componentSetIds = new WeakMap<Components, number>();

/** Opt module-stable component maps into static rendering. Components can
 * still read context when React mounts the cached elements. */
export function cacheableMarkdownComponents(components: Components): Components {
  if (!componentSetIds.has(components)) {
    componentSetIds.set(components, ++nextComponentSetId);
  }
  return Object.freeze(components);
}

cacheableMarkdownComponents(markdownComponents);

// Keep the same React tree when motion starts or ends so completed blocks
// retain their state. Both paths rely on react-markdown's synchronous,
// hook-free export. Re-check that contract when upgrading the dependency.
function renderMarkdown(content: string, components: Components, plugins = rehypePlugins) {
  return ReactMarkdown({
    children: content,
    remarkPlugins,
    rehypePlugins: plugins,
    components,
    urlTransform: markdownUrlTransform,
  });
}

/** Cache only the synchronous library renderer's context-free element tree.
 * Task/file-link providers and animated renderers remain per mount. */
function renderStaticMarkdown(
  content: string,
  components: Components,
  componentSetId: number,
): ReturnType<typeof ReactMarkdown> {
  const key = `${componentSetId}:${content}`;
  const cached = renderedMarkdown.get(key);
  if (cached) {
    renderedMarkdown.delete(key);
    renderedMarkdown.set(key, cached);
    return cached;
  }
  const result = renderMarkdown(content, components);
  if (key.length > MAX_RENDER_CHARACTERS) return result;
  while (
    renderedMarkdown.size >= MAX_RENDER_ENTRIES ||
    renderedCharacters + key.length > MAX_RENDER_CHARACTERS
  ) {
    const oldest = renderedMarkdown.keys().next().value;
    if (oldest === undefined) break;
    renderedMarkdown.delete(oldest);
    renderedCharacters -= oldest.length;
  }
  renderedMarkdown.set(key, result);
  renderedCharacters += key.length;
  return result;
}

/**
 * Coalesce append-only content growth while text motion is live.
 *
 * Token streaming delivers content updates every animation frame, and each
 * update re-parses the whole message. Flush at most once per interval with a
 * trailing edge so the final content always lands. Rewrites (changes that are
 * not pure appends) and renders without text motion always show the exact
 * content immediately.
 */
const LIVE_APPEND_FLUSH_INTERVAL_MS = 90;

function useStreamedMarkdownContent(content: string, live: boolean): string {
  const [shown, setShown] = useState(content);
  const latestRef = useRef(content);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushRef = useRef<number | null>(null);

  const clearPendingTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    latestRef.current = content;
    const latest = content;
    if (!live) {
      clearPendingTimer();
      lastFlushRef.current = null;
      setShown((current) => (current === latest ? current : latest));
      return;
    }
    if (shown === latest) return;
    if (!latest.startsWith(shown)) {
      clearPendingTimer();
      lastFlushRef.current = Date.now();
      setShown(latest);
      return;
    }
    const elapsed =
      lastFlushRef.current === null ? Number.POSITIVE_INFINITY : Date.now() - lastFlushRef.current;
    const wait = Math.max(0, LIVE_APPEND_FLUSH_INTERVAL_MS - elapsed);
    if (wait === 0) {
      clearPendingTimer();
      lastFlushRef.current = Date.now();
      setShown(latest);
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastFlushRef.current = Date.now();
      setShown(latestRef.current);
    }, wait);
    return clearPendingTimer;
  }, [content, live, shown]);

  return live ? shown : content;
}

/**
 * Markdown renderer behind a `memo` boundary keyed on the `content` string.
 *
 * `content` is a primitive, so React compares it by value. Keep optional
 * file-link props stable at the caller when possible; identical props bail out
 * of the memo and re-use the previously parsed element tree. The normalized
 * string and standard static element tree have bounded LRU caches,
 * so remounting a visited transcript does not repeat Markdown parsing.
 */
type MemoizedMarkdownProps = Omit<MarkdownFileLinkContextValue, "sessionId"> & {
  content: string;
  components?: Components;
  taskId?: string | null;
  animateText?: boolean;
};

export const MemoizedMarkdown = memo(function MemoizedMarkdown({
  content,
  worktreePath,
  relativeBasePath,
  sourcePrefixes,
  onOpenFile,
  fileRootAliases,
  components,
  taskId = null,
  animateText = false,
}: MemoizedMarkdownProps) {
  const inheritedContext = useContext(MarkdownFileLinkContext);
  const fileLinkContext = useMemo(
    () => ({
      sessionId: inheritedContext.sessionId,
      worktreePath: worktreePath ?? inheritedContext.worktreePath,
      relativeBasePath: relativeBasePath ?? inheritedContext.relativeBasePath,
      sourcePrefixes: sourcePrefixes ?? inheritedContext.sourcePrefixes,
      onOpenFile: onOpenFile ?? inheritedContext.onOpenFile,
      fileRootAliases: fileRootAliases ?? inheritedContext.fileRootAliases,
      // The opener maps paths against the inherited root only.
      vscodeFileOpener:
        worktreePath && worktreePath !== inheritedContext.worktreePath
          ? undefined
          : inheritedContext.vscodeFileOpener,
    }),
    [
      inheritedContext.vscodeFileOpener,
      fileRootAliases,
      inheritedContext.sessionId,
      inheritedContext.fileRootAliases,
      inheritedContext.onOpenFile,
      inheritedContext.relativeBasePath,
      inheritedContext.sourcePrefixes,
      inheritedContext.worktreePath,
      onOpenFile,
      relativeBasePath,
      sourcePrefixes,
      worktreePath,
    ],
  );
  const renderedContent = useStreamedMarkdownContent(content, animateText);
  const normalized = normalizeCached(renderedContent);
  const motionPlugins = useChatMarkdownMotion(normalized, animateText);
  const resolvedComponents = useMemo(() => {
    const base: Components = components ?? markdownComponents;
    if (!animateText) return base;
    const Span = base.span ?? "span";
    return {
      ...base,
      span: (props: ComponentProps<typeof ChatMotionSpan>) => {
        const { node, ...attributes } = props;
        if (
          node?.properties?.["data-chat-text-motion"] !== undefined ||
          attributes["data-chat-text-motion"] !== undefined
        )
          return <ChatMotionSpan {...props} />;
        return typeof Span === "string" ? createElement(Span, attributes) : <Span {...props} />;
      },
    };
  }, [animateText, components]);

  const staticComponents = components ?? markdownComponents;
  const componentSetId = componentSetIds.get(staticComponents);
  // Reuse the previous element tree when no render input changed, so store or
  // context updates that leave the content untouched never re-parse Markdown.
  const tree = useMemo(() => {
    if (componentSetId !== undefined && motionPlugins.length === 0) {
      return renderStaticMarkdown(normalized, staticComponents, componentSetId);
    }
    return renderMarkdown(normalized, resolvedComponents, [...rehypePlugins, ...motionPlugins]);
  }, [normalized, motionPlugins, resolvedComponents, componentSetId, staticComponents]);
  return (
    <MarkdownTaskContext.Provider value={taskId}>
      <MarkdownFileLinkContext.Provider value={fileLinkContext}>
        {tree}
      </MarkdownFileLinkContext.Provider>
    </MarkdownTaskContext.Provider>
  );
});
