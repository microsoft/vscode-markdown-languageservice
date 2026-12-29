/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as l10n from '@vscode/l10n';
import { HTMLElement, parse } from 'node-html-parser';
import * as lsp from 'vscode-languageserver-protocol';
import { LsConfiguration } from '../config.js';
import { ILogger, LogLevel } from '../logging.js';
import { IMdParser, Token } from '../parser.js';
import { MdTableOfContentsProvider } from '../tableOfContents.js';
import { ExternalHref, HrefKind, InternalHref, LinkDefinitionSet, MdLink, MdLinkDefinition, MdLinkKind } from '../types/documentLink.js';
import { arePositionsEqual, comparePosition, isBefore, translatePosition } from '../types/position.js';
import { rangeIntersects } from '../types/range.js';
import { ITextDocument, getDocUri, getLine } from '../types/textDocument.js';
import { coalesce } from '../util/arrays.js';
import { Disposable } from '../util/dispose.js';
import { findHtmlFragmentSeparator, getHtmlLinkAttributes } from '../util/html.js';
import { hasExternalScheme, resolveInternalDocumentLink } from '../util/mdLinks.js';
import { NoLinkRanges } from '../util/noLinkRanges.js';
import { parseLocationInfoFromFragment } from '../util/path.js';
import { r } from '../util/string.js';
import { URI } from '../util/vscodeUri.js';
import { IWorkspace, tryAppendMarkdownFileExtension } from '../workspace.js';
import { MdDocumentInfoCache, MdWorkspaceInfoCache } from '../workspaceCache.js';

type LinkData = { path: URI, fragment: string; isAngleBracketLink: boolean };

function withLinkFragment(target: URI, fragment: string): URI {
	// An existing fragment can identify the resource itself, for example a notebook cell.
	return fragment && !target.fragment ? target.with({ fragment }) : target;
}

function createHref(
	sourceDocUri: URI,
	link: string,
	workspace: IWorkspace,
): ExternalHref | InternalHref | undefined {
	if (hasExternalScheme(link)) {
		try {
			return { kind: HrefKind.External, uri: URI.parse(link), rawTarget: link };
		} catch (e) {
			console.warn(r`Failed to parse link ${link} in ${sourceDocUri.toString(true)}`);
			return undefined;
		}
	}

	const resolved = resolveInternalDocumentLink(sourceDocUri, link, workspace);
	if (!resolved) {
		return undefined;
	}

	return {
		kind: HrefKind.Internal,
		path: resolved.resource,
		fragment: resolved.linkFragment,
	};
}

function createMdLink(
	document: ITextDocument,
	targetText: string,
	preHrefText: string,
	rawLink: string,
	matchIndex: number,
	fullMatch: string,
	titleMatch: string | undefined,
	workspace: IWorkspace,
): MdLink | undefined {
	const isAngleBracketLink = rawLink.startsWith('<');
	const link = stripAngleBrackets(rawLink);

	let linkTarget: ExternalHref | InternalHref | undefined;
	try {
		linkTarget = createHref(getDocUri(document), link, workspace);
	} catch {
		return undefined;
	}
	if (!linkTarget) {
		return undefined;
	}

	const pre = targetText + preHrefText;
	const linkStartOffset = matchIndex;
	const linkStart = document.positionAt(linkStartOffset);
	const linkEnd = document.positionAt(linkStartOffset + fullMatch.length);

	const targetStart = document.positionAt(linkStartOffset + targetText.length);
	const targetRange: lsp.Range = { start: targetStart, end: linkEnd };

	const hrefStartOffset = linkStartOffset + pre.length + (isAngleBracketLink ? 1 : 0);
	const hrefStart = document.positionAt(hrefStartOffset);
	const hrefEnd = document.positionAt(hrefStartOffset + link.length);
	const hrefRange: lsp.Range = { start: hrefStart, end: hrefEnd };

	let titleRange: lsp.Range | undefined;
	if (titleMatch) {
		const indexOfTitleInLink = fullMatch.indexOf(titleMatch, pre.length + rawLink.length);
		if (indexOfTitleInLink >= 0) {
			const titleStartOffset = linkStartOffset + indexOfTitleInLink;
			titleRange = lsp.Range.create(
				document.positionAt(titleStartOffset),
				document.positionAt(titleStartOffset + titleMatch.length));
		}
	}

	return {
		kind: MdLinkKind.Link,
		href: linkTarget,
		source: {
			hrefText: link,
			resource: getDocUri(document),
			range: { start: linkStart, end: linkEnd },
			targetRange,
			hrefRange,
			isAngleBracketLink,
			...getLinkSourceFragmentInfo(document, link, hrefRange),
			titleRange,
		}
	};
}

function getLinkSourceFragmentInfo(document: ITextDocument, href: string, range: lsp.Range, rawAttribute?: string) {
	const raw = rawAttribute ?? href;
	const index = href.indexOf('#');
	const separator = index < 0 ? undefined : raw === href ? { index, text: '#' } : findHtmlFragmentSeparator(raw);
	const htmlAttribute = rawAttribute === undefined ? undefined : { fragmentSeparator: separator?.text ?? '' };
	if (!separator) {
		return {
			hrefPathText: raw,
			hrefPathRange: range,
			hrefFragmentRange: undefined,
			htmlAttribute,
		};
	}

	const pathEnd = document.offsetAt(range.start) + separator.index;
	return {
		hrefPathText: raw.slice(0, separator.index),
		hrefPathRange: { start: range.start, end: document.positionAt(pathEnd) },
		hrefFragmentRange: { start: document.positionAt(pathEnd + separator.text.length), end: range.end },
		htmlAttribute,
	};
}

const angleBracketLinkRe = /^<(.*)>$/;

/**
 * Used to strip brackets from the markdown link
 *
 * <http://example.com> will be transformed to http://example.com
*/
function stripAngleBrackets(link: string) {
	return link.replace(angleBracketLinkRe, '$1');
}

/**
 * Matches `[text](link)` or `[text](<link>)`
 */
const linkPattern = new RegExp(
	r`(?<!\\)` + // Must not start with escape

	// text
	r`(!?\[` + // open prefix match -->
	/**/r`(?:` +
	/*****/r`[^\[\]\\]|` + // Non-bracket chars, or...
	/*****/r`\\.|` + // Escaped char, or...
	/*****/r`\[[^\[\]]*\]` + // Matched bracket pair
	/**/r`)*` +
	r`\])` + // <-- close prefix match

	// Destination
	r`(\(\s*)` + // Pre href
	/**/r`(` +
	/*****/r`[^\s\(\)\<](?:[^\s\(\)]|\([^\s\(\)]*?\))*|` + // Link without whitespace, or...
	/*****/r`<(?:\\[<>]|[^<>])+>` + // In angle brackets
	/**/r`)` +

	// Title
	/**/r`\s*(?<title>"[^"]*"|'[^']*'|\([^\(\)]*\))?\s*` +
	r`\)`,
	'g');

/**
* Matches `[text][ref]` or `[shorthand]` or `[shorthand][]`
*/
const referenceLinkPattern = new RegExp(
	r`(?<![\]\\])` + // Must not start with another bracket
	r`(?:` +

	// [text][ref] or [text][]
	/**/r`(?<prefix>` + // Start link prefix
	/****/r`!?` + // Optional image ref
	/****/r`\[(?<text>(?:` +// Link text
	/******/r`\\.|` + // escaped character, or...
	/******/r`[^\[\]\\]|` + // non bracket char, or...
	/******/r`\[[^\[\]]*\]` + // matched bracket pair
	/****/`)*)\]` + // end link  text
	/****/r`\[` + // Start of link def
	/**/r`)` + // end link prefix
	/**/r`(?<ref>(?:[^\\\]]|\\.)*?)\]` + // link def

	/**/r`|` +

	// [shorthand] but not [!shorthand]
	/****/r`\[(?!\!)[ \t\r\n]*(?<shorthand>(?:\\.|[^\[\]\n\\])+?)[ \t\r\n]*\]` +
	r`)` +
	r`(?![\(])`,  // Must not be followed by a paren to avoid matching normal links
	'gm');

// Only spaces, tabs and line endings are padding in a reference label.
const unpaddedReferenceLabel = /[^ \t\r\n](?:.*[^ \t\r\n])?/s;

/**
 * Matches `<http://example.com>`
 */
const autoLinkPattern = /(?<!\\)<([a-z][a-z\d+.-]{1,31}:[^<>\s]*)>/gi;

// Scan labels independently so a rejected destination cannot consume the next line's label.
const definitionLabelPattern = /^([ \t>]*)(?:([-+*]|\d{1,9}[.)])[ \t]+)?\[(?!\^)((?:\\[^\r\n]|[^\[\]\\\r\n])+)\]:/gm;

function quoteDepth(prefix: string): number {
	return prefix.replace(/[^>]/g, '').length;
}

function getDefinitionTitleRange(document: ITextDocument, text: string, destinationEnd: number, blockStarts: ReadonlySet<number>, depth: number): lsp.Range | undefined {
	const titlePattern = /(?:[\t ]*\r?\n[\t >]*|[\t ]+)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))(?=[\t ]*$)/msy;
	titlePattern.lastIndex = destinationEnd;
	const match = titlePattern.exec(text);
	if (!match) {
		return undefined;
	}

	// A blank line or a new Markdown block interrupts a title, even if a closing quote follows.
	const end = document.positionAt(titlePattern.lastIndex);
	for (let line = document.positionAt(destinationEnd).line + 1; line <= end.line; ++line) {
		const content = getLine(document, line);
		const prefix = /^[\t >]*/.exec(content)![0];
		// Inside the title an extra '>' can be literal text. A new quote block
		// would have its own token, even if it started at a deeper nesting level.
		const markers = quoteDepth(prefix);
		if (blockStarts.has(line) || markers < depth || (markers === depth && prefix.length === content.length)) {
			return undefined;
		}
	}
	return lsp.Range.create(document.positionAt(titlePattern.lastIndex - match[1].length), end);
}

/**
 * The place a document link links to.
 */
export type ResolvedDocumentLinkTarget =
	| { readonly kind: 'file'; readonly uri: URI; positionOrRange?: lsp.Position | lsp.Range; fragment?: string }
	| { readonly kind: 'folder'; readonly uri: URI }
	| { readonly kind: 'external'; readonly uri: URI };

/**
 * Stateless object that extracts link information from markdown files.
 */
export class MdLinkComputer {

	readonly #tokenizer: IMdParser;
	readonly #workspace: IWorkspace;

	constructor(
		tokenizer: IMdParser,
		workspace: IWorkspace,
	) {
		this.#tokenizer = tokenizer;
		this.#workspace = workspace;
	}

	public async getAllLinks(document: ITextDocument, token: lsp.CancellationToken, nestedAttributes?: number[]): Promise<MdLink[]> {
		const tokens = await this.#tokenizer.tokenize(document);
		if (token.isCancellationRequested) {
			return [];
		}

		const { definitions, noLinkRanges } = this.#getLinkDefinitions(document, tokens);
		const offsets: number[] = [];
		const htmlLinks = this.#getHtmlLinks(document, noLinkRanges, nestedAttributes && offsets);
		const attributes = htmlLinks.map(link => link.source.hrefRange);
		const markdownRanges = noLinkRanges.concatInline(attributes);
		const inlineLinks = Array.from(this.#getInlineLinks(document, markdownRanges));
		// HTML and autolinks may occur in the label, but not the destination or title.
		const targets = noLinkRanges.concatInline(inlineLinks.map(link => link.source.targetRange));
		const referenceRanges = markdownRanges.concatInline(inlineLinks.map(link => link.source.range));
		const links = [...inlineLinks, ...this.#getReferenceLinks(document, referenceRanges)];
		const autoLinks = Array.from(this.#getAutoLinks(document, targets.concatInline(attributes)));
		if (nestedAttributes && offsets.length) {
			const overlapsInline = linkOverlapChecker(document, inlineLinks);
			const overlapsAuto = linkOverlapChecker(document, autoLinks);
			for (let i = 0; i < offsets.length; i += 2) {
				const start = offsets[i];
				const end = offsets[i + 1];
				if ((overlapsInline(start, end) || overlapsAuto(start, end)) && !targets.contains(document.positionAt(start), 'html_block')) {
					nestedAttributes.push(start, end);
				}
			}
		}
		const html = htmlLinks.filter(link => !targets.contains(link.source.hrefRange.start, 'html_block'));
		// Definitions are in document order, but rendered links are grouped by kind.
		const renderedRanges = definitions.some(def => def.isInParagraph)
			? [...links, ...autoLinks, ...html].map(link => link.source.range).sort((a, b) => comparePosition(a.start, b.start))
			: [];
		let linkIndex = 0;
		for (const def of definitions) {
			if (def.isInParagraph) {
				while (linkIndex < renderedRanges.length && isBefore(renderedRanges[linkIndex].end, def.source.range.start)) {
					++linkIndex;
				}
				if (linkIndex < renderedRanges.length && rangeIntersects(renderedRanges[linkIndex], def.source.range)) {
					continue;
				}
			}
			links.push(def);
		}
		return links.concat(autoLinks, html);
	}

	*#getInlineLinks(document: ITextDocument, noLinkRanges: NoLinkRanges): Iterable<MdLink> {
		const text = document.getText();
		for (const match of text.matchAll(linkPattern)) {
			const linkTextIncludingBrackets = match[1];
			const matchLinkData = createMdLink(document, linkTextIncludingBrackets, match[2], match[3], match.index ?? 0, match[0], match.groups?.['title'], this.#workspace);
			if (matchLinkData && !noLinkRanges.contains(matchLinkData.source.hrefRange.start)) {
				yield matchLinkData;

				// Also check for images in link text
				if (/\![\[\(]/.test(linkTextIncludingBrackets)) {
					const linkText = linkTextIncludingBrackets.slice(1, -1);
					const startOffset = (match.index ?? 0) + 1;
					for (const innerMatch of linkText.matchAll(linkPattern)) {
						const innerData = createMdLink(document, innerMatch[1], innerMatch[2], innerMatch[3], startOffset + (innerMatch.index ?? 0), innerMatch[0], innerMatch.groups?.['title'], this.#workspace);
						if (innerData && !noLinkRanges.contains(innerData.source.hrefRange.start)) {
							yield innerData;
						}
					}

					yield* this.#getReferenceLinksInText(document, linkText, startOffset, noLinkRanges);
				}
			}
		}
	}

	*#getAutoLinks(document: ITextDocument, noLinkRanges: NoLinkRanges): Iterable<MdLink> {
		const text = document.getText();
		const docUri = getDocUri(document);
		for (const match of text.matchAll(autoLinkPattern)) {
			const linkOffset = (match.index ?? 0);
			const linkStart = document.positionAt(linkOffset);
			const hrefStart = translatePosition(linkStart, { characterDelta: 1 });
			if (noLinkRanges.contains(hrefStart)) {
				continue;
			}

			const link = match[1];
			const linkTarget = createHref(docUri, link, this.#workspace);
			if (linkTarget?.kind !== HrefKind.External) {
				continue;
			}

			const linkEnd = translatePosition(linkStart, { characterDelta: match[0].length });
			const hrefEnd = translatePosition(hrefStart, { characterDelta: link.length });
			const hrefRange = { start: hrefStart, end: hrefEnd };
			yield {
				kind: MdLinkKind.AutoLink,
				href: linkTarget,
				source: {
					isAngleBracketLink: false,
					hrefText: link,
					resource: docUri,
					targetRange: hrefRange,
					hrefRange: hrefRange,
					range: { start: linkStart, end: linkEnd },
					...getLinkSourceFragmentInfo(document, link, hrefRange),
					titleRange: undefined,
				}
			};
		}
	}

	#getReferenceLinks(document: ITextDocument, noLinkRanges: NoLinkRanges): Iterable<MdLink> {
		const text = document.getText();
		return this.#getReferenceLinksInText(document, text, 0, noLinkRanges);
	}

	*#getReferenceLinksInText(document: ITextDocument, text: string, startingOffset: number, noLinkRanges: NoLinkRanges): Iterable<MdLink> {
		for (const match of text.matchAll(referenceLinkPattern)) {
			if (!match.groups) {
				continue;
			}

			const linkStartOffset = startingOffset + (match.index ?? 0);
			const linkStart = document.positionAt(linkStartOffset);
			if (noLinkRanges.contains(linkStart)) {
				continue;
			}

			const { ref, prefix, shorthand, text: label } = match.groups;
			const explicitRef = ref && unpaddedReferenceLabel.exec(ref)?.[0];
			const reference = explicitRef || unpaddedReferenceLabel.exec(shorthand ?? label)?.[0];
			if (!reference) {
				continue;
			}
			const isImage = match[0].startsWith('!');
			if (explicitRef && !isImage) {
				if (!label) {
					continue;
				}
				yield* this.#getReferenceLinksInText(document, label, linkStartOffset + 1, noLinkRanges);
			} else if (shorthand) {
				const line = getLine(document, linkStart.line);
				// Footnote definitions and list checkboxes are not reference links.
				if (reference.startsWith('^') && line[linkStart.character + match[0].length] === ':') {
					continue;
				}
				const checkboxMatch = line.match(/^\s*[\-\*\+]\s*\[x\]/i);
				if (checkboxMatch && linkStart.character < checkboxMatch[0].length) {
					continue;
				}
			}

			const targetStart = explicitRef ? prefix.length - 1 : isImage ? 1 : 0;
			const offset = linkStartOffset + match[0].indexOf(reference, targetStart + 1);
			const range = { start: linkStart, end: document.positionAt(linkStartOffset + match[0].length) };
			const hrefRange = { start: document.positionAt(offset), end: document.positionAt(offset + reference.length) };
			yield {
				kind: MdLinkKind.Link,
				source: {
					isAngleBracketLink: false,
					hrefText: reference,
					hrefPathText: reference,
					hrefPathRange: hrefRange,
					resource: getDocUri(document),
					range,
					targetRange: shorthand ? range : lsp.Range.create(
						document.positionAt(linkStartOffset + targetStart),
						explicitRef ? range.end : document.positionAt(linkStartOffset + prefix.length - 1)
					),
					hrefRange,
					hrefFragmentRange: undefined,
					titleRange: undefined, // TODO: support title
				},
				href: {
					kind: HrefKind.Reference,
					ref: reference,
				}
			};
		}
	}

	#getLinkDefinitions(document: ITextDocument, tokens: readonly Token[]) {
		const codeRanges = NoLinkRanges.compute(tokens, document);
		const text = document.getText();
		const docUri = getDocUri(document);
		let definitions: MdLinkDefinition[] = [];
		const excluded: lsp.Range[] = [];
		const paragraphLabels: { text: string; range: lsp.Range }[] = [];
		const blockStarts = new Set<number>();
		const renderedBlocks: { start: number; end: number; type: string }[] = [];
		for (const token of tokens) {
			if (token.map) {
				blockStarts.add(token.map[0]);
				if (token.type === 'paragraph_open' || token.type === 'heading_open' || token.type === 'tr_open') {
					renderedBlocks.push({ start: token.map[0], end: token.map[1], type: token.type });
				}
			}
		}
		let block = 0;
		const destinationPattern = /[\t \u00a0]*(?:\r?\n([\t >\u00a0]*))?([^\s<]\S*|<(?:\\[^\r\n]|[^<>\\\r\n])*>)/y;
		let lastDefinitionLine = -1;
		for (const label of text.matchAll(definitionLabelPattern)) {
			const linkStart = document.positionAt(label.index);
			if (linkStart.line <= lastDefinitionLine || codeRanges.contains(linkStart)) {
				continue;
			}
			while (block < renderedBlocks.length && renderedBlocks[block].end <= linkStart.line) {
				++block;
			}
			const rendered = renderedBlocks[block];
			const [, prefix, listMarker, reference] = label;
			const isInParagraph = !!rendered && rendered.start <= linkStart.line;
			if (isInParagraph) {
				if (rendered.type !== 'paragraph_open') {
					continue;
				}
				if (!listMarker) {
					paragraphLabels.push({ text: reference, range: lsp.Range.create(linkStart, document.positionAt(label.index + label[0].length - 1)) });
				}
			}

			destinationPattern.lastIndex = label.index + label[0].length;
			const destination = destinationPattern.exec(text);
			if (!destination) {
				continue;
			}

			const destinationEnd = destinationPattern.lastIndex;
			const [, continuation, rawLinkText] = destination;
			const depth = quoteDepth(prefix);
			const isAngleBracketLink = angleBracketLinkRe.test(rawLinkText);
			const linkText = stripAngleBrackets(rawLinkText);
			const hrefStart = document.positionAt(destinationEnd - rawLinkText.length + (isAngleBracketLink ? 1 : 0));
			const hrefEnd = translatePosition(hrefStart, { characterDelta: linkText.length });
			const hrefRange = { start: hrefStart, end: hrefEnd };

			if (continuation !== undefined && (quoteDepth(continuation) !== depth || blockStarts.has(hrefStart.line))) {
				continue;
			}
			const titleRange = getDefinitionTitleRange(document, text, destinationEnd, blockStarts, depth);
			if (!titleRange && getLine(document, hrefEnd.line).slice(hrefEnd.character + (isAngleBracketLink ? 1 : 0)).trim()) {
				continue;
			}
			// Preserve list-item shorthand such as "- [ref]: description" (vscode#162691).
			if (listMarker && !isAngleBracketLink && !titleRange) {
				continue;
			}
			const target = createHref(docUri, linkText, this.#workspace);
			if (!target) {
				continue;
			}

			const refStart = translatePosition(linkStart, { characterDelta: label[0].indexOf('[') + 1 });
			const refRange: lsp.Range = { start: refStart, end: translatePosition(refStart, { characterDelta: reference.length }) };
			lastDefinitionLine = titleRange?.end.line ?? hrefEnd.line;
			const linkEnd = lsp.Position.create(lastDefinitionLine, getLine(document, lastDefinitionLine).length);
			const range = lsp.Range.create(linkStart, linkEnd);
			if (!isInParagraph) {
				excluded.push(range);
			}
			definitions.push({
				kind: MdLinkKind.Definition,
				isInParagraph,
				container: listMarker ? 'list' : depth ? 'blockquote' : undefined,
				source: {
					isAngleBracketLink,
					hrefText: linkText,
					resource: docUri,
					range,
					targetRange: hrefRange,
					hrefRange,
					...getLinkSourceFragmentInfo(document, linkText, hrefRange),
					titleRange,
				},
				ref: { text: reference, range: refRange },
				href: target,
			});
		}

		// Keep loose and incomplete labels out of diagnostics, unless the label
		// itself references a real definition. The rest of the paragraph is prose.
		if (paragraphLabels.length) {
			const blocks = new LinkDefinitionSet(definitions.filter(def => !def.isInParagraph));
			for (const label of paragraphLabels) {
				if (!blocks.lookup(label.text)) {
					excluded.push(label.range);
				}
			}
			definitions = definitions.filter(def => !def.isInParagraph || !blocks.lookup(def.ref.text));
		}
		return { definitions, noLinkRanges: codeRanges.concatInline(excluded) };
	}

	#getHtmlLinks(document: ITextDocument, noLinkRanges: NoLinkRanges, offsets?: number[]): MdLink[] {
		const text = document.getText();
		if (!/<[a-z][\w-]*\s/i.test(text)) {
			return [];
		}

		let tree: HTMLElement;
		try {
			tree = parse(text);
		} catch {
			return [];
		}
		const links: MdLink[] = [];
		const docUri = getDocUri(document);
		const visit = (node: HTMLElement) => {
			for (const { start, raw, href } of getHtmlLinkAttributes(node)) {
				// Attribute syntax matters for extraction even if the URL cannot resolve.
				if (offsets && !isEscaped(text, node.range[0])) {
					offsets.push(start, start + raw.length);
				}
				if (href === undefined) {
					continue;
				}

				const linkStart = document.positionAt(start);
				if (noLinkRanges.contains(linkStart, 'html_block')) {
					continue;
				}
				const linkTarget = createHref(docUri, href, this.#workspace);
				if (!linkTarget) {
					continue;
				}

				const hrefRange = { start: linkStart, end: document.positionAt(start + raw.length) };
				links.push({
					kind: MdLinkKind.Link,
					href: linkTarget,
					source: {
						isAngleBracketLink: false,
						hrefText: href,
						resource: docUri,
						targetRange: hrefRange,
						hrefRange,
						range: hrefRange,
						...getLinkSourceFragmentInfo(document, href, hrefRange, raw),
						titleRange: undefined,
					}
				});
			}

			for (const child of node.childNodes) {
				if (child instanceof HTMLElement) {
					visit(child);
				}
			}
		};
		visit(tree);
		return links;
	}
}

function isEscaped(text: string, offset: number): boolean {
	let start = offset;
	while (start > 0 && text[start - 1] === '\\') {
		--start;
	}
	return (offset - start) % 2 !== 0;
}

// Links and attributes are visited in source order. Skip unrelated attributes
// without allocating positions or keeping them in the document cache.
function linkOverlapChecker(document: ITextDocument, links: readonly MdLink[]) {
	let i = 0;
	let start = -1;
	let end = -1;
	return (from: number, to: number) => {
		while (end <= from && i < links.length) {
			const range = links[i++].source.range;
			start = document.offsetAt(range.start);
			end = document.offsetAt(range.end);
		}
		return from < end && start < to;
	};
}

export interface MdDocumentLinksInfo {
	readonly links: readonly MdLink[];
	/** Start/end offset pairs in source order, only for HTML values overlapping Markdown links. */
	readonly nestedAttributes: readonly number[];
	readonly definitions: LinkDefinitionSet;
}

/**
 * Stateful object which provides links for markdown files the workspace.
 */
export class MdLinkProvider extends Disposable {

	readonly #linkCache: MdDocumentInfoCache<MdDocumentLinksInfo>;

	readonly #linkComputer: MdLinkComputer;
	readonly #config: LsConfiguration;
	readonly #workspace: IWorkspace;
	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #logger: ILogger;

	constructor(
		config: LsConfiguration,
		tokenizer: IMdParser,
		workspace: IWorkspace,
		tocProvider: MdTableOfContentsProvider,
		logger: ILogger,
	) {
		super();

		this.#config = config;
		this.#workspace = workspace;
		this.#tocProvider = tocProvider;
		this.#logger = logger;

		this.#linkComputer = new MdLinkComputer(tokenizer, this.#workspace);
		this.#linkCache = this._register(new MdDocumentInfoCache(this.#workspace, (doc, token) => this.getLinksWithoutCaching(doc, token)));
	}

	public getLinks(document: ITextDocument): Promise<MdDocumentLinksInfo> {
		return this.#linkCache.getForDocument(document);
	}

	public async getLinksWithoutCaching(doc: ITextDocument, token: lsp.CancellationToken): Promise<MdDocumentLinksInfo> {
		this.#logger.log(LogLevel.Debug, 'LinkProvider.compute', { document: doc.uri, version: doc.version });

		const nestedAttributes: number[] = [];
		const links = await this.#linkComputer.getAllLinks(doc, token, nestedAttributes);
		return {
			links,
			nestedAttributes,
			definitions: new LinkDefinitionSet(links),
		};
	}

	public async provideDocumentLinks(document: ITextDocument, token: lsp.CancellationToken): Promise<lsp.DocumentLink[]> {
		const { links, definitions } = await this.getLinks(document);
		if (token.isCancellationRequested) {
			return [];
		}

		// The editor merges these with its own URL matches in source order.
		return coalesce(links.map(data => this.#toValidDocumentLink(data, definitions)))
			.sort((a, b) => comparePosition(a.range.start, b.range.start));
	}

	public async resolveDocumentLink(inLink: lsp.DocumentLink, token: lsp.CancellationToken): Promise<lsp.DocumentLink | undefined> {
		const linkData = this.#reviveLinkHrefData(inLink);
		if (!linkData) {
			return undefined;
		}

		const target = await this.#resolveInternalLinkTarget(linkData, token);
		switch (target.kind) {
			case 'folder':
				inLink.target = this.#createCommandUri('revealInExplorer', linkData.path);
				break;
			case 'external':
				inLink.target = target.uri.toString(true);
				break;
			case 'file':
				if (target.positionOrRange) {
					inLink.target = this.#createOpenAtPosCommand(target.uri, target.positionOrRange);
				} else {
					inLink.target = target.uri.toString();
				}
				break;
		}

		return inLink;
	}

	public async resolveLinkTarget(linkText: string, sourceDoc: URI, token: lsp.CancellationToken): Promise<ResolvedDocumentLinkTarget | undefined> {
		const href = createHref(sourceDoc, linkText, this.#workspace);
		if (href?.kind !== HrefKind.Internal) {
			return undefined;
		}

		return this.#resolveInternalLinkTarget({ path: href.path, fragment: href.fragment, isAngleBracketLink: false }, token);
	}

	async #resolveInternalLinkTarget(linkData: LinkData, token: lsp.CancellationToken): Promise<ResolvedDocumentLinkTarget> {
		let target = linkData.path;

		// If there's a containing document, don't bother with trying to resolve the
		// link to a workspace file as one will not exist
		const containingContext = this.#workspace.getContainingDocument?.(target);
		if (!containingContext) {
			const stat = await this.#workspace.stat(target);
			if (stat?.isDirectory) {
				return { kind: 'folder', uri: target };
			}

			if (token.isCancellationRequested) {
				return { kind: 'folder', uri: target };
			}

			if (!stat) {
				const dotMdResource = tryAppendMarkdownFileExtension(this.#config, target);
				if (dotMdResource && await this.#workspace.stat(dotMdResource)) {
					target = dotMdResource;
				} else {
					return { kind: 'file', uri: withLinkFragment(target, linkData.fragment) };
				}
			}
		}

		if (!linkData.fragment) {
			return { kind: 'file', uri: target };
		}

		// Try navigating with fragment that sets line number
		const locationLinkPosition = parseLocationInfoFromFragment(linkData.fragment);
		if (locationLinkPosition) {
			return { kind: 'file', uri: target, positionOrRange: locationLinkPosition };
		}

		// Try navigating to header in file
		const doc = await this.#workspace.openMarkdownDocument(target);
		if (token.isCancellationRequested) {
			return { kind: 'file', uri: target };
		}

		if (doc) {
			const toc = await this.#tocProvider.getForContainingDoc(doc, token);
			let entry = toc.lookByLink({ fragment: linkData.fragment, isAngleBracketLink: linkData.isAngleBracketLink });
			if (!entry) {
				// Also check HTML id attributes
				const tocWithHtmlIds = await this.#tocProvider.getForDocument(doc, { includeHtmlIds: true });
				entry = tocWithHtmlIds.lookByLink({ fragment: linkData.fragment, isAngleBracketLink: linkData.isAngleBracketLink });
			}
			if (entry) {
				return {
					kind: 'file',
					uri: URI.parse(entry.declarationLocation.uri),
					positionOrRange: entry.declarationLocation.range.start,
					fragment: linkData.fragment
				};
			}
		}

		return { kind: 'file', uri: withLinkFragment(target, linkData.fragment) };
	}

	#reviveLinkHrefData(link: lsp.DocumentLink): LinkData | undefined {
		if (!link.data) {
			return undefined;
		}

		const mdLink = link.data as MdLink;
		if (mdLink.href.kind !== HrefKind.Internal) {
			return undefined;
		}

		return {
			path: URI.from(mdLink.href.path),
			fragment: mdLink.href.fragment,
			isAngleBracketLink: mdLink.source.isAngleBracketLink,
		};
	}

	#toValidDocumentLink(link: MdLink, definitionSet: LinkDefinitionSet): lsp.DocumentLink | undefined {
		// Empty destinations are valid reference targets, but not valid editor ranges.
		if (arePositionsEqual(link.source.hrefRange.start, link.source.hrefRange.end)) {
			return undefined;
		}
		switch (link.href.kind) {
			case HrefKind.External: {
				return {
					range: link.source.hrefRange,
					target: link.href.rawTarget,
				};
			}
			case HrefKind.Internal: {
				return {
					range: link.source.hrefRange,
					target: undefined, // Needs to be resolved later
					tooltip: l10n.t('Follow link'),
					data: link,
				};
			}
			case HrefKind.Reference: {
				// We only render reference links in the editor if they are actually defined.
				// This matches how reference links are rendered by markdown-it.
				const def = definitionSet.lookup(link.href.ref);
				if (!def) {
					return undefined;
				}

				const target = this.#createOpenAtPosCommand(link.source.resource, def.source.hrefRange.start);
				return {
					range: link.source.hrefRange,
					tooltip: l10n.t('Go to link definition'),
					target: target,
					data: link
				};
			}
		}
	}

	#createCommandUri(command: string, ...args: unknown[]): string {
		return `command:${command}?${encodeURIComponent(JSON.stringify(args))}`;
	}

	#createOpenAtPosCommand(resource: URI, posOrRange: lsp.Position | lsp.Range): string {
		const start = lsp.Range.is(posOrRange) ? posOrRange.start : posOrRange;
		const end = lsp.Range.is(posOrRange) ? posOrRange.end : posOrRange;

		// If the resource itself already has a fragment, we need to handle opening specially
		// instead of using `file://path.md#L123` style uris
		if (resource.fragment) {
			// Match the args of `vscode.open`
			return this.#createCommandUri('vscodeMarkdownLanguageservice.open', resource, {
				selection: lsp.Range.create(start, end),
			});
		}

		const startFragment = `L${start.line + 1},${start.character + 1}`;
		const endFragment = (start.line === end.line && start.character === end.character)
			? ''
			: `-L${end.line + 1},${end.character + 1}`;
		return resource.with({
			fragment: startFragment + endFragment
		}).toString(true);
	}
}

export function createWorkspaceLinkCache(
	parser: IMdParser,
	workspace: IWorkspace,
) {
	const linkComputer = new MdLinkComputer(parser, workspace);
	return new MdWorkspaceInfoCache(workspace, (doc, token) => linkComputer.getAllLinks(doc, token));
}
