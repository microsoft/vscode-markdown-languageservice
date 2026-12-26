/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { ILogger, LogLevel } from '../logging.js';
import { MdTableOfContentsProvider, TableOfContents, TocEntry, TocHeaderEntry } from '../tableOfContents.js';
import { MdLinkDefinition, MdLinkKind } from '../types/documentLink.js';
import { isBefore } from '../types/position.js';
import { ITextDocument } from '../types/textDocument.js';
import { MdLinkProvider } from './documentLinks.js';

export interface MdDocumentSymbol extends lsp.DocumentSymbol {
	/** The original heading level (1–6), omitted for link definitions. */
	readonly headingLevel?: number;
	children?: MdDocumentSymbol[];
}

interface MarkdownSymbol {
	readonly level: number;
	readonly parent: MarkdownSymbol | undefined;
	readonly children: MdDocumentSymbol[];
	readonly range: lsp.Range;
}

export interface ProvideDocumentSymbolOptions {
	readonly includeLinkDefinitions?: boolean;
}

export class MdDocumentSymbolProvider {

	readonly #tocProvider: MdTableOfContentsProvider;
	readonly #linkProvider: MdLinkProvider;
	readonly #logger: ILogger;

	constructor(
		tocProvider: MdTableOfContentsProvider,
		linkProvider: MdLinkProvider,
		logger: ILogger,
	) {
		this.#tocProvider = tocProvider;
		this.#linkProvider = linkProvider;
		this.#logger = logger;
	}

	public async provideDocumentSymbols(document: ITextDocument, options: ProvideDocumentSymbolOptions, token: lsp.CancellationToken): Promise<MdDocumentSymbol[]> {
		this.#logger.log(LogLevel.Debug, 'DocumentSymbolProvider.provideDocumentSymbols', { document: document.uri, version: document.version });

		const linkSymbols = await (options.includeLinkDefinitions ? this.#provideLinkDefinitionSymbols(document, token) : []);
		if (token.isCancellationRequested) {
			return [];
		}

		const toc = await this.#tocProvider.getForDocument(document);
		if (token.isCancellationRequested) {
			return [];
		}

		return this.#toSymbolTree(document, linkSymbols, toc);
	}

	#toSymbolTree(document: ITextDocument, linkSymbols: readonly MdDocumentSymbol[], toc: TableOfContents): MdDocumentSymbol[] {
		const root: MarkdownSymbol = {
			level: -Infinity,
			children: [],
			parent: undefined,
			range: lsp.Range.create(0, 0, document.lineCount + 1, 0),
		};
		const additionalSymbols = [...linkSymbols];
		this.#buildTocSymbolTree(root, toc.entries, additionalSymbols);
		// Put remaining link definitions into top level document instead of last header
		root.children.push(...additionalSymbols);
		return root.children;
	}

	async #provideLinkDefinitionSymbols(document: ITextDocument, token: lsp.CancellationToken): Promise<MdDocumentSymbol[]> {
		const { links } = await this.#linkProvider.getLinks(document);
		if (token.isCancellationRequested) {
			return [];
		}

		return links
			.filter(link => link.kind === MdLinkKind.Definition)
			.map((link): MdDocumentSymbol => this.#definitionToDocumentSymbol(link as MdLinkDefinition));
	}

	#definitionToDocumentSymbol(def: MdLinkDefinition): MdDocumentSymbol {
		return {
			kind: lsp.SymbolKind.Constant,
			name: `[${def.ref.text}]`,
			selectionRange: def.ref.range,
			range: def.source.range,
		};
	}

	#buildTocSymbolTree(root: MarkdownSymbol, entries: readonly TocEntry[], additionalSymbols: MdDocumentSymbol[]): void {
		let parent: MarkdownSymbol | undefined = root;
		for (const entry of entries) {
			if (entry.kind !== 'header') {
				continue;
			}

			while (additionalSymbols.length && isBefore(additionalSymbols[0].range.end, entry.sectionLocation.range.start)) {
				parent.children.push(additionalSymbols.shift()!);
			}

			while (parent && entry.level <= parent.level) {
				parent = parent.parent;
			}

			if (!parent) {
				// Should not happen
				return;
			}

			const symbol = this.#tocToDocumentSymbol(entry);
			symbol.children = [];
			parent.children.push(symbol);

			parent = { level: entry.level, children: symbol.children, parent, range: entry.sectionLocation.range };
		}
	}

	#tocToDocumentSymbol(entry: TocHeaderEntry): MdDocumentSymbol {
		return {
			name: entry.text || '#'.repeat(entry.level),
			headingLevel: entry.level,
			kind: lsp.SymbolKind.String,
			range: entry.sectionLocation.range,
			selectionRange: entry.sectionLocation.range
		};
	}
}
