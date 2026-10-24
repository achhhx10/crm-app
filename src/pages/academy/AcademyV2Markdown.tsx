import React from 'react';
import { cn } from '../../lib/utils';

/**
 * RENDU MARKDOWN SÛR — sans `dangerouslySetInnerHTML`.
 *
 * Le contenu pédagogique est du markdown éditorial (titres, listes, emphases,
 * citations, blocs de code). React échappe déjà chaque chaîne qu'il rend :
 * en construisant des éléments React (et non du HTML concaténé), une balise
 * `<script>` écrite dans une leçon reste du TEXTE visible, elle ne s'exécute
 * jamais. C'est la garantie qu'on veut pour du contenu importé.
 *
 * Les liens ne sont rendus cliquables que pour `http(s)`, `mailto` et les
 * chemins internes commençant par `/` : un `javascript:` reste affiché en
 * texte, il ne peut pas devenir une URL exécutable.
 */

const LINK_PROTOCOL = /^(https?:\/\/|mailto:|\/)/i;

/** Découpe une ligne en emphases / code / liens, sans jamais interpréter de HTML. */
export function renderInlineMarkdown(text: string, keyPrefix = 'i'): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let index = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) nodes.push(text.slice(lastIndex, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${index++}`;

    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (link && LINK_PROTOCOL.test(link[2])) {
        const external = /^https?:/i.test(link[2]);
        nodes.push(
          <a
            key={key}
            href={link[2]}
            className="font-medium text-primary underline-offset-2 hover:underline"
            {...(external ? { target: '_blank', rel: 'noreferrer noopener' } : {})}
          >
            {link[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
  return nodes;
}

type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; lines: string[] }
  | { type: 'ul' | 'ol'; items: string[] }
  | { type: 'quote'; lines: string[] }
  | { type: 'code'; text: string }
  | { type: 'hr' };

/** Parseur de blocs minimaliste, suffisant pour le contenu du pack. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (!trimmed) {
      index += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith('```')) {
        body.push(lines[index]);
        index += 1;
      }
      index += 1; // ferme le bloc (ou fin de document)
      blocks.push({ type: 'code', text: body.join('\n') });
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() });
      index += 1;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      index += 1;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quote: string[] = [];
      while (index < lines.length && lines[index].trim().startsWith('>')) {
        quote.push(lines[index].trim().replace(/^>\s?/, ''));
        index += 1;
      }
      blocks.push({ type: 'quote', lines: quote });
      continue;
    }

    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (index < lines.length && /^[-*]\s+/.test(lines[index].trim())) {
        items.push(lines[index].trim().replace(/^[-*]\s+/, ''));
        index += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (index < lines.length && /^\d+[.)]\s+/.test(lines[index].trim())) {
        items.push(lines[index].trim().replace(/^\d+[.)]\s+/, ''));
        index += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index].trim();
      if (
        !current ||
        current.startsWith('#') ||
        current.startsWith('```') ||
        current.startsWith('>') ||
        /^[-*]\s+/.test(current) ||
        /^\d+[.)]\s+/.test(current) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(current)
      ) {
        break;
      }
      paragraph.push(current);
      index += 1;
    }
    blocks.push({ type: 'paragraph', lines: paragraph });
  }

  return blocks;
}

const HEADING_CLASSES: Record<number, string> = {
  1: 'text-xl font-semibold tracking-tight',
  2: 'text-lg font-semibold tracking-tight',
  3: 'text-base font-semibold',
  4: 'text-sm font-semibold uppercase tracking-wide text-muted-foreground',
};

/**
 * Rendu d'un contenu markdown. Les titres commencent volontairement à `h2`
 * pour ne jamais concurrencer le `<h1>` de la page.
 */
export function MarkdownContent({
  text,
  className,
  testId = 'markdown-content',
}: {
  text: string;
  className?: string;
  testId?: string;
}) {
  const blocks = parseMarkdownBlocks(text);

  return (
    <div
      className={cn('space-y-3 text-sm leading-relaxed text-foreground', className)}
      data-testid={testId}
    >
      {blocks.map((block, blockIndex) => {
        const key = `b-${blockIndex}`;
        switch (block.type) {
          case 'heading': {
            const level = Math.min(4, Math.max(1, block.level));
            const Tag = (`h${Math.min(level + 1, 6)}` as unknown) as 'h2';
            return (
              <Tag key={key} className={HEADING_CLASSES[level]}>
                {renderInlineMarkdown(block.text, key)}
              </Tag>
            );
          }
          case 'paragraph':
            return (
              <p key={key} className="text-muted-foreground">
                {renderInlineMarkdown(block.lines.join(' '), key)}
              </p>
            );
          case 'ul':
            return (
              <ul key={key} className="list-disc space-y-1 pl-5 text-muted-foreground">
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`} className="break-words">
                    {renderInlineMarkdown(item, `${key}-${itemIndex}`)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} className="list-decimal space-y-1 pl-5 text-muted-foreground">
                {block.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`} className="break-words">
                    {renderInlineMarkdown(item, `${key}-${itemIndex}`)}
                  </li>
                ))}
              </ol>
            );
          case 'quote':
            return (
              <blockquote
                key={key}
                className="border-l-4 border-primary/40 bg-muted/30 py-2 pl-3 text-muted-foreground"
              >
                {block.lines.map((line, lineIndex) => (
                  <p key={`${key}-${lineIndex}`}>{renderInlineMarkdown(line, `${key}-${lineIndex}`)}</p>
                ))}
              </blockquote>
            );
          case 'code':
            return (
              <pre
                key={key}
                className="overflow-x-auto rounded-md border border-border bg-muted/50 p-3 text-xs"
              >
                <code>{block.text}</code>
              </pre>
            );
          case 'hr':
            return <hr key={key} className="border-border" />;
          default:
            return null;
        }
      })}
    </div>
  );
}
