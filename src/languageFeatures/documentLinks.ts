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
import { ExternalHref, findLinkAtPosition, HrefKind, InternalHref, LinkDefinitionSet, MdLink, MdLinkDefinition, MdLinkKind, ReferenceLinkMap } from '../types/documentLink.js';
import { arePositionsEqual, comparePosition, isBefore, translatePosition } from '../types/position.js';
import { rangeIntersects } from '../types/range.js';
import { ITextDocument, getDocUri, getLine } from '../types/textDocument.js';
import { coalesce } from '../util/arrays.js';
import { Disposable } from '../util/dispose.js';
import { findHtmlFragmentSeparator, getHtmlLinkAttributes } from '../util/html.js';
import { AutoLink, getLinkBlocks, InlineTarget, isEscaped, Label, scanLinks } from '../util/linkScanner.js';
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
	start: number,
	target: InlineTarget,
	workspace: IWorkspace,
): MdLink | undefined {
	const rawLink = document.getText().slice(target.hrefStart, target.hrefEnd);
	const isAngleBracketLink = rawLink.startsWith('<');
	const link = isAngleBracketLink ? rawLink.slice(1, -1) : rawLink;
	if (!link) {
		return;
	}

	let linkTarget: ExternalHref | InternalHref | undefined;
	try {
		linkTarget = createHref(getDocUri(document), link.trim(), workspace);
	} catch {
		return undefined;
	}
	if (!linkTarget) {
		return undefined;
	}

	const linkStart = document.positionAt(start);
	const linkEnd = document.positionAt(target.end);
	const targetStart = document.positionAt(target.start);
	const targetRange: lsp.Range = { start: targetStart, end: linkEnd };

	const hrefStartOffset = target.hrefStart + (isAngleBracketLink ? 1 : 0);
	const hrefStart = document.positionAt(hrefStartOffset);
	const hrefEnd = document.positionAt(hrefStartOffset + link.length);
	const hrefRange: lsp.Range = { start: hrefStart, end: hrefEnd };

	const titleRange = target.title
		? lsp.Range.create(document.positionAt(target.title[0]), document.positionAt(target.title[1]))
		: undefined;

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

// Scan labels independently so a rejected destination cannot consume the next line's label.
const definitionLabelPattern = /^((?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))*)\[(?!\^)((?:\\[^\r\n]|[^\[\]\\\r\n])+)\]:/gm;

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

		const blocks = getLinkBlocks(tokens);
		const { definitions, excluded, hasDefinition } = this.#getLinkDefinitions(document, tokens, blocks.ranges, blocks.blockStarts);
		const { labels, autoLinks: autoLinkRanges, noLinkRanges: codeRanges } = scanLinks(document, tokens, blocks, hasDefinition);
		const noLinkRanges = codeRanges.concatInline(excluded);
		const offsets: number[] | undefined = nestedAttributes && (labels.length || autoLinkRanges.length) ? [] : undefined;
		const htmlLinks = document.getText().includes('<') ? this.#getHtmlLinks(document, noLinkRanges, offsets) : [];
		const attributes = htmlLinks.map(link => link.source.hrefRange);
		const markdownRanges = noLinkRanges.concatInline(attributes);
		const { inlineLinks, references } = this.#getMarkdownLinks(document, labels, markdownRanges);
		const links = inlineLinks.concat(references);
		let autoLinks: MdLink[] = [];
		let html: MdLink[] = [];
		if (autoLinkRanges.length || htmlLinks.length || offsets?.length) {
			// HTML and autolinks may occur in the label, but not the destination or title.
			const targets = noLinkRanges.concatInline(inlineLinks.map(link => link.source.targetRange));
			autoLinks = Array.from(this.#getAutoLinks(document, autoLinkRanges, targets.concatInline(attributes)));
			html = htmlLinks.filter(link => !targets.contains(link.source.hrefRange.start, 'html_block'));
			if (nestedAttributes && offsets?.length) {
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
		}
		// Definitions are in document order, but rendered links are grouped by kind.
		const renderedRanges = definitions.some(def => def.isInParagraph)
			? [...links, ...autoLinks, ...html].map(link => link.source.range).sort((a, b) => comparePosition(a.start, b.start))
			: [];
		let linkIndex = 0;
		for (const def of definitions) {
			if (def.isInParagraph) {
				if (codeRanges.contains(def.source.range.start)) {
					continue;
				}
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

	#getMarkdownLinks(document: ITextDocument, labels: readonly Label[], noLinkRanges: NoLinkRanges) {
		const inlineLinks: MdLink[] = [];
		const references: MdLink[] = [];
		let labelEnd = 0;
		let nestedReference = false;
		for (const label of labels) {
			const { start, close, target } = label;
			if (close < 0 || label.invalidated || (label.unresolved && (label.requiresDefinition || (!label.image && start < labelEnd))) || noLinkRanges.containsOffset(document, start)) {
				continue;
			}
			if (target) {
				if (noLinkRanges.containsOffset(document, target.hrefStart)) {
					continue;
				}
				const link = createMdLink(document, start, target, this.#workspace);
				if (link) {
					inlineLinks.push(link);
				}
			} else {
				const link = this.#getReferenceLink(document, label);
				if (!link) {
					continue;
				}
				nestedReference ||= start < labelEnd;
				references.push(link);
			}
			labelEnd = Math.max(labelEnd, close);
		}
		// Image references precede the reference enclosing them.
		if (nestedReference) {
			references.sort((a, b) => comparePosition(a.source.range.end, b.source.range.end));
		}
		return { inlineLinks, references };
	}

	*#getAutoLinks(document: ITextDocument, ranges: readonly AutoLink[], noLinkRanges: NoLinkRanges): Iterable<MdLink> {
		const text = document.getText();
		const docUri = getDocUri(document);
		for (const { start, end } of ranges) {
			const linkStart = document.positionAt(start);
			if (noLinkRanges.contains(linkStart)) {
				continue;
			}

			const linkEnd = translatePosition(linkStart, { characterDelta: end - start });
			const hrefRange = {
				start: translatePosition(linkStart, { characterDelta: 1 }),
				end: translatePosition(linkEnd, { characterDelta: -1 }),
			};
			const link = text.slice(start + 1, end - 1);
			const linkTarget = createHref(docUri, link, this.#workspace);
			if (linkTarget?.kind !== HrefKind.External) {
				continue;
			}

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

	#getReferenceLink(document: ITextDocument, { start, close, referenceEnd, reference, inHeading, unresolved }: Label): MdLink | undefined {
		if (!reference) {
			return;
		}
		const text = document.getText();
		const open = text[start] === '!' ? start + 1 : start;
		const { offset, text: ref } = reference;
		const explicit = offset > close;
		const linkStart = document.positionAt(start);
		if (!referenceEnd) {
			// Footnote definitions and list checkboxes are not reference links.
			if (ref.startsWith('^') && text[close + 1] === ':') {
				return;
			}
			if (!inHeading && open === start && /^x$/i.test(ref) && /^\s*[-*+]\s*$/.test(text.slice(start - linkStart.character, start))) {
				return;
			}
		}

		const range = { start: linkStart, end: document.positionAt(referenceEnd ?? close + 1) };
		const hrefRange = { start: document.positionAt(offset), end: document.positionAt(offset + ref.length) };
		return {
			kind: MdLinkKind.Link,
			source: {
				isAngleBracketLink: false,
				hrefText: ref,
				hrefPathText: ref,
				hrefPathRange: hrefRange,
				resource: getDocUri(document),
				range,
				targetRange: !referenceEnd ? range : lsp.Range.create(
					document.positionAt(explicit ? close + 1 : open),
					explicit ? range.end : document.positionAt(close + 1)
				),
				hrefRange,
				hrefFragmentRange: undefined,
				titleRange: undefined,
			},
			href: {
				kind: HrefKind.Reference,
				ref,
				heading: !inHeading ? undefined : unresolved ? 'unresolved' : !referenceEnd ? 'shortcut' : explicit ? 'full' : 'collapsed',
			}
		};
	}

	#getLinkDefinitions(document: ITextDocument, tokens: readonly Token[], codeRanges: NoLinkRanges, blockStarts: ReadonlySet<number>) {
		const text = document.getText();
		let definitions: MdLinkDefinition[] = [];
		let blocks: ReferenceLinkMap<boolean> | undefined;
		const hasDefinition = (ref: string) => blocks?.has(ref) ?? false;
		const excluded: lsp.Range[] = [];
		if (!text.includes(']:')) {
			return { definitions, excluded, hasDefinition };
		}
		const docUri = getDocUri(document);
		const paragraphLabels: { text: string; range: lsp.Range }[] = [];
		const renderedBlocks: { start: number; end: number; type: string }[] = [];
		for (const token of tokens) {
			if (token.map && (token.type === 'paragraph_open' || token.type === 'heading_open' || token.type === 'tr_open')) {
				renderedBlocks.push({ start: token.map[0], end: token.map[1], type: token.type });
			}
		}
		let block = 0;
		// As in inline destinations, Unicode spaces inside a URL are not title separators.
		// eslint-disable-next-line no-control-regex
		const destinationPattern = /[\t \u00a0]*(?:\r?\n([\t >\u00a0]*))?([^\x00-\x20\x7f<][^\x00-\x20\x7f]*|<(?:\\[^\r\n]|[^<>\\\r\n])*>)/y;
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
			const [, prefix, reference] = label;
			const listMarker = /[^ \t>]/.test(prefix);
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
			// A list item parsed as prose can start with a shortcut followed by a colon (vscode#162691).
			if (listMarker && isInParagraph) {
				continue;
			}
			lastDefinitionLine = titleRange?.end.line ?? hrefEnd.line;
			const linkEnd = lsp.Position.create(lastDefinitionLine, getLine(document, lastDefinitionLine).length);
			const range = lsp.Range.create(linkStart, linkEnd);
			if (!isInParagraph) {
				blocks ??= new ReferenceLinkMap();
				blocks.set(reference, true);
				excluded.push(range);
			}

			const target = createHref(docUri, linkText.trim(), this.#workspace);
			if (!target && isInParagraph) {
				continue;
			}
			const refStart = translatePosition(linkStart, { characterDelta: label[0].indexOf('[') + 1 });
			const refRange: lsp.Range = { start: refStart, end: translatePosition(refStart, { characterDelta: reference.length }) };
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
				href: target ?? { kind: HrefKind.Unresolved },
			});
		}

		// Keep loose and incomplete labels out of diagnostics, unless the label
		// itself references a real definition. The rest of the paragraph is prose.
		if (paragraphLabels.length) {
			for (const label of paragraphLabels) {
				if (!hasDefinition(label.text)) {
					excluded.push(label.range);
				}
			}
			definitions = definitions.filter(def => !def.isInParagraph || !hasDefinition(def.ref.text));
		}
		return { definitions, excluded, hasDefinition };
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
			for (const { start, raw, href } of getHtmlLinkAttributes(node, !!offsets)) {
				// Markdown escapes do not apply inside raw HTML blocks.
				if (isEscaped(text, node.range[0]) && !noLinkRanges.containsOffset(document, node.range[0])) {
					continue;
				}
				// Attribute syntax matters for extraction even if the URL cannot resolve.
				offsets?.push(start, start + raw.length);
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
	readonly allLinks: readonly MdLink[];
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
		const allLinks = await this.#linkComputer.getAllLinks(doc, token, nestedAttributes);
		// Label lookup and sorting need all declarations, even when a destination
		// cannot be resolved for navigation or diagnostics.
		const links = allLinks.some(link => link.href.kind === HrefKind.Unresolved)
			? allLinks.filter(link => link.href.kind !== HrefKind.Unresolved)
			: allLinks;
		return {
			allLinks,
			links,
			nestedAttributes,
			definitions: new LinkDefinitionSet(allLinks),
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
			const toc = await this.#tocProvider.getForContainingDoc(doc, token, { includeHtmlIds: linkData.isAngleBracketLink });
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
			case HrefKind.Unresolved:
				return undefined;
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
				if (!def || def.href.kind === HrefKind.Unresolved) {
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

export async function getLinkAtPosition(document: ITextDocument, links: readonly MdLink[], position: lsp.Position, tocProvider: MdTableOfContentsProvider) {
	const link = findLinkAtPosition(links, position);
	if (link?.href.kind === HrefKind.Reference && link.href.ref.includes('<')) {
		const toc = await tocProvider.getForDocument(document, { includeHtmlIds: true });
		if (toc.lookupByPosition(position)?.kind === 'html-id') {
			return undefined;
		}
	}
	return link;
}

export function createWorkspaceLinkCache(
	parser: IMdParser,
	workspace: IWorkspace,
) {
	const linkComputer = new MdLinkComputer(parser, workspace);
	return new MdWorkspaceInfoCache(workspace, (doc, token) => linkComputer.getAllLinks(doc, token));
}
