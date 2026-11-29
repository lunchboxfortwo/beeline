import type { MarkdownBlock, MarkdownSpan } from "./parseMarkdown";
import { parseMarkdownSpans } from "./parseMarkdownSpans";

// Split a pipe-delimited table row into cells, stripping only the leading/trailing
// empty strings caused by outer pipes while preserving interior empty cells.
function splitTableRow(line: string): string[] {
    let cells = line.trim().split('|').map(cell => cell.trim());
    if (cells.length > 0 && cells[0] === '') cells = cells.slice(1);
    if (cells.length > 0 && cells[cells.length - 1] === '') cells = cells.slice(0, -1);
    return cells;
}

function parseTable(lines: string[], startIndex: number): { table: MarkdownBlock | null; nextIndex: number } {
    let index = startIndex;
    const tableLines: string[] = [];

    // Collect consecutive lines that contain pipe characters, skipping blank lines
    // that LLMs often insert between table rows
    while (index < lines.length) {
        if (lines[index].includes('|')) {
            tableLines.push(lines[index]);
            index++;
        } else if (lines[index].trim() === '') {
            index++;
        } else {
            break;
        }
    }

    if (tableLines.length < 2) {
        return { table: null, nextIndex: startIndex };
    }

    // Validate that the second line is a separator containing dashes, which distinguishes tables from plain text
    const separatorLine = tableLines[1].trim();
    const isSeparator = /^[|\s\-:=]*$/.test(separatorLine) && separatorLine.includes('-');

    if (!isSeparator) {
        return { table: null, nextIndex: startIndex };
    }

    const headers = splitTableRow(tableLines[0])
        .map(cell => parseMarkdownSpans(cell, false));

    if (headers.length === 0) {
        return { table: null, nextIndex: startIndex };
    }

    // Extract data rows from remaining lines (skipping the separator line)
    const rows: MarkdownSpan[][][] = [];
    for (let i = 2; i < tableLines.length; i++) {
        const rowCells = splitTableRow(tableLines[i])
            .map(cell => parseMarkdownSpans(cell, false));
        if (rowCells.length > 0) {
            rows.push(rowCells);
        }
    }

    const table: MarkdownBlock = {
        type: 'table',
        headers,
        rows
    };

    return { table, nextIndex: index };
}

function parseDisplayMath(
    lines: string[],
    startIndex: number,
    open: '\\[' | '$$',
    close: '\\]' | '$$',
): { block: MarkdownBlock | null; nextIndex: number } {
    const firstTrimmed = lines[startIndex].trim();
    if (!firstTrimmed.startsWith(open)) {
        return { block: null, nextIndex: startIndex };
    }

    // Single-line display math: `\[ ... \]` or `$$ ... $$`
    if (firstTrimmed.length > open.length + close.length && firstTrimmed.endsWith(close)) {
        const inner = firstTrimmed.slice(open.length, firstTrimmed.length - close.length).trim();
        if (inner.length > 0) {
            return { block: { type: 'math-block', content: inner }, nextIndex: startIndex + 1 };
        }
        return { block: null, nextIndex: startIndex };
    }

    // Multi-line display math: scan forward for a matching closing delimiter.
    // Streaming safety: if no closing delimiter exists yet, leave lines as plain text.
    const bodyLines: string[] = [];
    const firstRemainder = firstTrimmed.slice(open.length).trim();
    if (firstRemainder.length > 0) {
        bodyLines.push(firstRemainder);
    }

    let cursor = startIndex + 1;
    while (cursor < lines.length) {
        const candidate = lines[cursor].trim();
        // Never swallow a fenced code block if a display math opening is unclosed.
        if (candidate.startsWith('```')) {
            return { block: null, nextIndex: startIndex };
        }
        if (candidate === close) {
            const content = bodyLines.join('\n').trim();
            if (content.length > 0) {
                return { block: { type: 'math-block', content }, nextIndex: cursor + 1 };
            }
            return { block: null, nextIndex: startIndex };
        }
        if (candidate.endsWith(close)) {
            const beforeClose = candidate.slice(0, candidate.length - close.length).trim();
            if (beforeClose.length > 0) {
                bodyLines.push(beforeClose);
            }
            const content = bodyLines.join('\n').trim();
            if (content.length > 0) {
                return { block: { type: 'math-block', content }, nextIndex: cursor + 1 };
            }
            return { block: null, nextIndex: startIndex };
        }
        bodyLines.push(lines[cursor]);
        cursor++;
    }

    return { block: null, nextIndex: startIndex };
}

function codeBlock(language: string | null, content: string): MarkdownBlock {
    return language === 'mermaid' ? { type: 'mermaid', content } : { type: 'code-block', language, content };
}

function appendQuoteBlocks(blocks: MarkdownBlock[], lines: string[]) {
    let proseStart = 0;
    const appendProse = (end: number) => {
        const text = lines.slice(proseStart, end).join('\n');
        if (text.trim()) blocks.push({ type: 'quote', content: parseMarkdownSpans(text, false) });
    };
    for (let index = 0; index < lines.length; index++) {
        const opening = lines[index].trim();
        if (!opening.startsWith('```')) continue;
        let closing = index + 1;
        while (closing < lines.length && lines[closing].trim() !== '```') closing++;
        if (closing === lines.length) break;
        appendProse(index);
        blocks.push(codeBlock(opening.slice(3).trim() || null, lines.slice(index + 1, closing).join('\n')));
        index = closing;
        proseStart = closing + 1;
    }
    appendProse(lines.length);
}

export function parseMarkdownBlock(markdown: string, document = false) {
    const blocks: MarkdownBlock[] = [];
    const lines = markdown.split('\n');
    let index = 0;
    outer: while (index < lines.length) {
        const line = lines[index];
        index++;

        // Headers
        for (let i = 1; i <= 6; i++) {
            if (line.startsWith(`${'#'.repeat(i)} `)) {
                blocks.push({ type: 'header', level: i as 1 | 2 | 3 | 4 | 5 | 6, content: parseMarkdownSpans(line.slice(i + 1).trim(), true) });
                continue outer;
            }
        }

        // Trim
        let trimmed = line.trim();

        // Consecutive quote lines form one block; a bare `>` keeps a paragraph break.
        if (/^>\s?/.test(trimmed)) {
            const quoted = [line.trimStart().replace(/^>[ \t]?/, '')];
            while (index < lines.length && lines[index].trimStart().startsWith('>')) {
                quoted.push(lines[index++].trimStart().replace(/^>[ \t]?/, ''));
            }
            appendQuoteBlocks(blocks, quoted);
            continue;
        }

        // Code block
        if (trimmed.startsWith('```')) {
            const language = trimmed.slice(3).trim() || null;
            if (lines.slice(index).every(line => !line.trim())) {
                blocks.push({ type: 'text', content: [{ styles: [], text: trimmed, url: null }] });
                break;
            }
            let content = [];
            while (index < lines.length) {
                const nextLine = lines[index];
                if (nextLine.trim() === '```') {
                    index++;
                    break;
                }
                content.push(nextLine);
                index++;
            }
            blocks.push(codeBlock(language, content.join('\n')));
            continue;
        }

        // Display math block (`\[ ... \]` or `$$ ... $$`, single-line or multi-line).
        // Only closed delimiter pairs become math blocks so streaming chunks stay plain text.
        if (trimmed.startsWith('\\[') || trimmed.startsWith('$$')) {
            const open = trimmed.startsWith('\\[') ? '\\[' : '$$';
            const close = open === '\\[' ? '\\]' : '$$';
            const { block, nextIndex } = parseDisplayMath(lines, index - 1, open, close);
            if (block) {
                blocks.push(block);
                index = nextIndex;
                continue outer;
            }
        }

        // Horizontal rule
        if (trimmed === '---') {
            blocks.push({ type: 'horizontal-rule' });
            continue;
        }

        // Options block
        if (trimmed.startsWith('<options>')) {
            let items: string[] = [];
            while (index < lines.length) {
                const nextLine = lines[index];
                if (nextLine.trim() === '</options>') {
                    index++;
                    break;
                }
                // Extract content from <option> tags
                const optionMatch = nextLine.match(/<option>(.*?)<\/option>/);
                if (optionMatch) {
                    items.push(optionMatch[1]);
                }
                index++;
            }
            if (items.length > 0) {
                blocks.push({ type: 'options', items });
            }
            continue;
        }

        // Image block
        const imageMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
        if (imageMatch) {
            blocks.push({ type: 'image', alt: imageMatch[1], url: imageMatch[2].trim() });
            continue;
        }

        // If it is a numbered list
        const numberedListMatch = trimmed.match(/^(\d+)\.\s+/);
        if (numberedListMatch) {
            const indent = line.length - line.trimStart().length;
            let allLines = [{ number: parseInt(numberedListMatch[1]), indent, content: trimmed.slice(numberedListMatch[0].length) }];
            while (index < lines.length) {
                const nextRaw = lines[index];
                const nextTrimmed = nextRaw.trim();
                const nextMatch = nextTrimmed.match(/^(\d+)\.\s+/);
                if (!nextMatch) break;
                const nextIndent = nextRaw.length - nextRaw.trimStart().length;
                allLines.push({ number: parseInt(nextMatch[1]), indent: nextIndent, content: nextTrimmed.slice(nextMatch[0].length) });
                index++;
            }
            const baseIndent = allLines[0].indent;
            blocks.push({ type: 'numbered-list', items: allLines.map((l) => ({ number: l.number, depth: Math.floor((l.indent - baseIndent) / 2), spans: parseMarkdownSpans(l.content, false) })) });
            continue;
        }

        // If it is a list
        const listMatch = trimmed.match(/^([-*+])\s+/);
        if (listMatch) {
            const indent = line.length - line.trimStart().length;
            let allLines = [{ indent, content: trimmed.slice(listMatch[0].length) }];
            while (index < lines.length) {
                const nextRaw = lines[index];
                const nextTrimmed = nextRaw.trim();
                const nextMatch = nextTrimmed.match(/^([-*+])\s+/);
                if (!nextMatch) break;
                const nextIndent = nextRaw.length - nextRaw.trimStart().length;
                allLines.push({ indent: nextIndent, content: nextTrimmed.slice(nextMatch[0].length) });
                index++;
            }
            const baseIndent = allLines[0].indent;
            blocks.push({ type: 'list', items: allLines.map((l) => {
                const task = l.content.match(/^\[([ xX])\]\s+/);
                return {
                    depth: Math.floor((l.indent - baseIndent) / 2),
                    ...(task ? { checked: task[1].toLowerCase() === 'x' } : {}),
                    spans: parseMarkdownSpans(task ? l.content.slice(task[0].length) : l.content, false),
                };
            }) });
            continue;
        }

        // Check for table
        if (trimmed.includes('|') && !trimmed.startsWith('```')) {
            const { table, nextIndex } = parseTable(lines, index - 1);
            if (table) {
                blocks.push(table);
                index = nextIndex;
                continue outer;
            }
        }

        // Fallback
        if (trimmed.length > 0) {
            blocks.push({ type: 'text', content: parseMarkdownSpans(trimmed, false) });
        }
    }
    return blocks;
}
