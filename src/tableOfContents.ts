/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { HTMLElement, parse as parseHtml } from 'node-html-parser';
import { URI } from './util/vscodeUri.js';
import { ILogger, LogLevel } from './logging.js';
import { IMdParser, Token } from './parser.js';
import { githubSlugifier, ISlug, ISlugifier } from './slugify.js';
import { rangeContains } from './types/range.js';
import { getDocUri, getLine, ITextDocument } from './types/textDocument.js';
import { Disposable } from './util/dispose.js';
import { getHtmlAttributeValueRange } from './util/html.js';
import { isEscaped, scanLinks } from './util/linkScanner.js';
import { NoLinkRanges } from './util/noLinkRanges.js';
import { parseLocationInfoFromFragment } from './util/path.js';
import { ResourceMap } from './util/resourceMap.js';
import { IWorkspace } from './workspace.js';
import { MdDocumentInfoCache } from './workspaceCache.js';

export type TocEntry = TocHeaderEntry | TocHtmlIdEntry;

export interface TocHeaderEntry {
	readonly kind: 'header';
	readonly isSetext: boolean;

	readonly slug: ISlug;

	/**
	 * The display text of the entry.
	 */
	readonly text: string;

	readonly level: number;

	/**
	 * The range of the header declaration.
	 *
	 * For the doc:
	 *
	 * ```md
	 * # Head #
	 * text
	 * ```
	 *
	 * This is the range of `# Head #`
	 */
	readonly declarationLocation: lsp.Location;

	/**
	 * The range of the header text.
	 *
	 * For the doc:
	 *
	 * ```md
	 * # Head #
	 * text
	 * ```
	 *
	 * This is the range of `Head`
	 */
	readonly idDeclarationLocation: lsp.Location;

	/**
	 * The entire range of the header section.
	 *
	* For the doc:
	 *
	 * ```md
	 * # Head #
	 * text
	 * # Next head #
	 * ```
	 *
	 * This is the range from `# Head #` to `# Next head #`
	 */
	readonly sectionLocation: lsp.Location;
}

export interface TocHtmlIdEntry {
	readonly kind: 'html-id';

	readonly slug: ISlug;

	/**
	 * The raw id attribute value.
	 */
	readonly text: string;

	/**
	 * Location of the id attribute value in the document.
	 */
	readonly declarationLocation: lsp.Location;
}

export interface TocCreateOptions {
	readonly includeHtmlIds?: boolean;
}

export class TableOfContents {

	public static async create(parser: IMdParser, document: ITextDocument, token: lsp.CancellationToken, options?: TocCreateOptions): Promise<TableOfContents> {
		const tokens = await parser.tokenize(document);
		if (token.isCancellationRequested) {
			return new TableOfContents([], parser.slugifier);
		}

		const headers = this.#buildTocFromTokens(parser, document, tokens);
		const htmlIds = options?.includeHtmlIds ? this.#getHtmlIdEntries(parser, document, tokens) : [];
		return new TableOfContents(headers, parser.slugifier, htmlIds);
	}

	public static combine(cells: readonly (TableOfContents | undefined)[], slugifier: ISlugifier): TableOfContents {
		return new TableOfContents(cells.flatMap(cell => cell?.headers ?? []), slugifier, cells.flatMap(cell => cell ? cell.#htmlIds : []));
	}

	static #buildTocFromTokens(parser: IMdParser, document: ITextDocument, tokens: readonly Token[]): TocHeaderEntry[] {
		const docUri = getDocUri(document);

		const toc: TocHeaderEntry[] = [];
		const slugBuilder = parser.slugifier.createBuilder();

		type HeaderInfo = { open: Token; body: Token[] };

		const headers: HeaderInfo[] = [];
		let currentHeader: HeaderInfo | undefined;

		for (const token of tokens) {
			switch (token.type) {
				case 'heading_open': {
					currentHeader = { open: token, body: [] };
					headers.push(currentHeader);
					break;
				}
				case 'heading_close': {
					currentHeader = undefined;
					break;
				}
				default: {
					currentHeader?.body.push(token);
					break;
				}
			}
		}

		for (const { open, body } of headers) {
			if (!open.map) {
				continue;
			}

			const lineNumber = open.map[0];
			const line = getLine(document, lineNumber);
			const inline = body.find(token => token.type === 'inline');
			// The inline map covers all title lines but excludes the Setext underline.
			const lastLineNumber = inline?.map ? inline.map[1] - 1 : Math.max(lineNumber, open.map[1] - 2);
			const lastLine = lastLineNumber === lineNumber ? line : getLine(document, lastLineNumber);
			const bodyText = TableOfContents.#getHeaderTitleAsPlainText(body);
			const slug = slugBuilder.add(bodyText);

			const headerLocation: lsp.Location = {
				uri: docUri.toString(),
				range: lsp.Range.create(lineNumber, 0, lastLineNumber, lastLine.length)
			};

			const headerTextLocation: lsp.Location = {
				uri: docUri.toString(),
				range: TableOfContents.#getHeaderTextRange(open.markup, inline?.content, headerLocation.range, line, lastLine)
			};

			toc.push({
				kind: 'header',
				isSetext: open.markup === '=' || open.markup === '-',
				slug,
				text: bodyText.trim(),
				level: TableOfContents.#getHeaderLevel(open.markup),
				sectionLocation: headerLocation, // Populated in next steps
				declarationLocation: headerLocation,
				idDeclarationLocation: headerTextLocation
			});
		}

		// Get full range of section
		return toc.map((entry, startIndex): TocHeaderEntry => {
			let end: number | undefined = undefined;
			for (let i = startIndex + 1; i < toc.length; ++i) {
				const targetToc = toc[i];
				if (targetToc.level <= entry.level) {
					end = targetToc.declarationLocation.range.start.line - 1;
					break;
				}
			}
			const endLine = end ?? document.lineCount - 1;
			return {
				...entry,
				sectionLocation: {
					uri: docUri.toString(),
					range: lsp.Range.create(
						entry.sectionLocation.range.start,
						{ line: endLine, character: getLine(document, endLine).length })
				}
			};
		});
	}

	static #getHeaderTextRange(markup: string, rawText: string | undefined, range: lsp.Range, line: string, lastLine: string): lsp.Range {
		const isAtx = markup.startsWith('#');
		const markerEnd = isAtx ? line.indexOf(markup) + markup.length : 0;
		const firstLine = isAtx ? rawText : rawText?.split('\n', 1)[0];
		if (firstLine) {
			// ATX text follows the opening hashes. Setext text ends the line,
			// and continuation lines can have their own container prefixes.
			const start = isAtx ? line.indexOf(firstLine, markerEnd) : line.lastIndexOf(firstLine);
			if (start >= 0) {
				const end = range.start.line === range.end.line ? start + firstLine.length : lastLine.trimEnd().length;
				return lsp.Range.create(range.start.line, start, range.end.line, end);
			}
		}

		// Empty ATX titles and parsers without matching inline source.
		if (isAtx) {
			const rest = line.slice(markerEnd);
			const start = line.length - rest.trimStart().length;
			const text = rest.replace(/[ \t]#+[ \t]*$/, '').trim();
			return lsp.Range.create(range.start.line, start, range.start.line, start + text.length);
		}

		const prefix = line.match(/^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])(?=[ \t]))*/)?.[0] ?? '';
		return lsp.Range.create(range.start.line, prefix.length, range.end.line, lastLine.length);
	}

	static #getHeaderLevel(markup: string): number {
		if (markup === '=') {
			return 1;
		} else if (markup === '-') {
			return 2;
		} else { // '#', '##', ...
			return markup.length;
		}
	}

	static #tokenToPlainText(token: Token): string {
		if (token.children) {
			return token.children.map(TableOfContents.#tokenToPlainText).join('');
		}

		switch (token.type) {
			case 'text':
			case 'emoji':
			case 'code_inline':
				return token.content;
			default:
				return '';
		}
	}

	static #getHeaderTitleAsPlainText(headerTitleParts: readonly Token[]): string {
		return headerTitleParts
			.map(TableOfContents.#tokenToPlainText)
			.join('')
			.trim();
	}

	static #getHtmlIdEntries(parser: IMdParser, document: ITextDocument, tokens: readonly Token[]): TocHtmlIdEntry[] {
		const text = document.getText();
		if (!/<\w/.test(text)) {
			return [];
		}

		let tree: ReturnType<typeof parseHtml>;
		try {
			tree = parseHtml(text);
		} catch {
			return [];
		}

		const docUri = getDocUri(document);
		const noLinkRanges = TableOfContents.#getHtmlIdExclusions(document, tokens, text);

		const entries: TocHtmlIdEntry[] = [];
		this.#collectHtmlIdEntries(tree, document, parser, docUri, noLinkRanges, entries);

		return entries;
	}

	static #getHtmlIdExclusions(document: ITextDocument, tokens: readonly Token[], text: string): NoLinkRanges {
		if (!text.includes('[') && !text.includes('`') && !text.includes('<!--')) {
			return NoLinkRanges.fromBlocks(tokens);
		}
		const { noLinkRanges, definitions, labels, hasDefinition } = scanLinks(document, tokens);
		const hidden = definitions.filter(def => !def.isInParagraph).map(def => def.range);
		for (const label of labels) {
			if (label.invalidated || (!label.image && !label.target && !label.referenceEnd)) {
				continue;
			}
			if (!label.target && !(label.reference && hasDefinition(label.reference.text))) {
				continue;
			}
			// Images render their labels as alt text. Only ordinary link labels can emit HTML.
			const start = label.image ? label.start : label.close + 1;
			const end = label.target?.end ?? label.referenceEnd ?? label.close + 1;
			if (start < end) {
				hidden.push(lsp.Range.create(document.positionAt(start), document.positionAt(end)));
			}
		}
		return noLinkRanges.concatInline(hidden);
	}

	static #collectHtmlIdEntries(node: HTMLElement, document: ITextDocument, parser: IMdParser, docUri: URI, noLinkRanges: NoLinkRanges, entries: TocHtmlIdEntry[]): void {
		const idValue = node.attributes?.['id'];
		if (idValue && (!isEscaped(document.getText(), node.range[0]) || noLinkRanges.containsOffset(document, node.range[0]))) {
			const range = getHtmlAttributeValueRange(document, node, 'id');
			// Exclude code blocks and inline code, but allow html_block since ids inside HTML are valid
			if (range && !noLinkRanges.contains(range.start, 'html_block')) {
				entries.push({
					kind: 'html-id',
					slug: parser.slugifier.fromFragment(idValue),
					text: idValue,
					declarationLocation: { uri: docUri.toString(), range },
				});
			}
		}

		for (const child of node.childNodes) {
			if (child instanceof HTMLElement) {
				this.#collectHtmlIdEntries(child, document, parser, docUri, noLinkRanges, entries);
			}
		}
	}

	readonly #slugifier: ISlugifier;
	readonly #htmlIds: readonly TocHtmlIdEntry[];
	#bySlug?: Map<string, TocEntry>;
	public readonly entries: readonly TocEntry[];

	private constructor(
		public readonly headers: readonly TocHeaderEntry[],
		slugifier: ISlugifier,
		htmlIds: readonly TocHtmlIdEntry[] = [],
	) {
		this.#slugifier = slugifier;
		this.#htmlIds = htmlIds;
		this.entries = headers;
		if (htmlIds.length) {
			// Keep all declarations selectable, but only offer the winning fragment targets.
			const seen = new Set(headers.map(header => header.slug.value));
			const entries: TocEntry[] = [...headers];
			for (const id of htmlIds) {
				if (!seen.has(id.slug.value)) {
					seen.add(id.slug.value);
					entries.push(id);
				}
			}
			this.entries = entries;
		}
	}

	public lookupByFragment(fragmentText: string): TocEntry | undefined {
		return this.lookupBySlug(this.#slugifier.fromFragment(fragmentText));
	}

	public lookupByPosition(position: lsp.Position): TocEntry | undefined {
		const contains = (entry: TocEntry) => rangeContains(entry.declarationLocation.range, position);
		return this.#htmlIds.find(contains) ?? this.headers.find(contains);
	}

	public lookupBySlug(slug: ISlug): TocEntry | undefined {
		// Index repeated lookups while respecting custom slugifiers' equality rules.
		if (this.#slugifier === githubSlugifier) {
			if (!this.#bySlug) {
				this.#bySlug = new Map();
				for (const entry of this.entries) {
					if (!this.#bySlug.has(entry.slug.value)) {
						this.#bySlug.set(entry.slug.value, entry);
					}
				}
			}
			return this.#bySlug.get(slug.value.toLowerCase());
		}
		return this.entries.find(entry => entry.slug.equals(slug));
	}

	#getLinkSlug(fragment: string, isAngleBracketLink: boolean): ISlug {
		const literal = this.#slugifier.fromFragment(fragment);
		if (!isAngleBracketLink || this.lookupBySlug(literal)?.kind === 'html-id') {
			return literal;
		}
		const heading = this.#slugifier.fromHeading(fragment);
		return this.lookupBySlug(heading)?.kind === 'html-id' ? literal : heading;
	}

	public lookByLink(link: { readonly isAngleBracketLink: boolean; readonly fragment: string; }): TocEntry | undefined {
		return !link.fragment || parseLocationInfoFromFragment(link.fragment) ? undefined : this.lookupBySlug(this.#getLinkSlug(link.fragment, link.isAngleBracketLink));
	}
}

export class MdTableOfContentsProvider extends Disposable {

	readonly #cache: MdDocumentInfoCache<TableOfContents>;
	readonly #htmlIdResources = new ResourceMap<true>();

	readonly #parser: IMdParser;
	readonly #workspace: IWorkspace;
	readonly #logger: ILogger;

	constructor(
		parser: IMdParser,
		workspace: IWorkspace,
		logger: ILogger,
	) {
		super();

		this.#parser = parser;
		this.#workspace = workspace;
		this.#logger = logger;

		this.#cache = this._register(new MdDocumentInfoCache<TableOfContents>(workspace, (doc, token) => {
			const includeHtmlIds = this.#htmlIdResources.has(getDocUri(doc));
			this.#logger.log(LogLevel.Debug, 'TableOfContentsProvider.create', { document: doc.uri, version: doc.version, includeHtmlIds });
			return TableOfContents.create(parser, doc, token, { includeHtmlIds });
		}));
	}

	public get(resource: URI, options?: TocCreateOptions): Promise<TableOfContents | undefined> {
		if (options?.includeHtmlIds && !this.#htmlIdResources.has(resource)) {
			this.#htmlIdResources.set(resource, true);
			this.#cache.invalidate(resource);
		}
		return this.#cache.get(resource);
	}

	public getForDocument(doc: ITextDocument, options?: TocCreateOptions): Promise<TableOfContents> {
		const uri = getDocUri(doc);
		if (options?.includeHtmlIds && !this.#htmlIdResources.has(uri)) {
			this.#htmlIdResources.set(uri, true);
			this.#cache.invalidate(uri);
		}
		return this.#cache.getForDocument(doc);
	}

	public async getForLink(resource: URI, token: lsp.CancellationToken): Promise<TableOfContents | undefined> {
		const toc = await this.get(resource, { includeHtmlIds: true });
		return toc && this.#withSiblingCells(resource, toc, token, { includeHtmlIds: true });
	}

	public async getForContainingDoc(doc: ITextDocument, token: lsp.CancellationToken, options?: TocCreateOptions, preview?: TableOfContents): Promise<TableOfContents> {
		const toc = preview ?? await this.getForDocument(doc, options);
		return this.#withSiblingCells(getDocUri(doc), toc, token, options);
	}

	async #withSiblingCells(uri: URI, toc: TableOfContents, token: lsp.CancellationToken, options?: TocCreateOptions): Promise<TableOfContents> {
		const context = this.#workspace.getContainingDocument?.(uri);
		if (!context || token.isCancellationRequested) {
			return toc;
		}
		// Keep the original declaration objects (including their cell URI and range) for reference matching.
		const cells = await Promise.all(Array.from(context.children, cell =>
			cell.uri.toString() === uri.toString() ? toc : this.get(cell.uri, options)));
		return TableOfContents.combine(cells, this.#parser.slugifier);
	}
}
