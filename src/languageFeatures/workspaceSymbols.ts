/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as lsp from 'vscode-languageserver-protocol';
import { ITextDocument } from '../types/textDocument.js';
import { Disposable } from '../util/dispose.js';
import { fuzzyContains } from '../util/string.js';
import { IWorkspace } from '../workspace.js';
import { MdWorkspaceInfoCache } from '../workspaceCache.js';
import { MdDocumentSymbol, MdDocumentSymbolProvider } from './documentSymbols.js';

export interface MdWorkspaceSymbol extends lsp.WorkspaceSymbol {
	/** The original heading level (1–6). */
	readonly headingLevel?: number;
}

export class MdWorkspaceSymbolProvider extends Disposable {

	readonly #cache: MdWorkspaceInfoCache<readonly MdWorkspaceSymbol[]>;
	readonly #symbolProvider: MdDocumentSymbolProvider;

	constructor(
		workspace: IWorkspace,
		symbolProvider: MdDocumentSymbolProvider,
	) {
		super();
		this.#symbolProvider = symbolProvider;

		this.#cache = this._register(new MdWorkspaceInfoCache(workspace, (doc, token) => this.provideDocumentSymbolInformation(doc, token)));
	}

	public async provideWorkspaceSymbols(query: string, token: lsp.CancellationToken): Promise<MdWorkspaceSymbol[]> {
		const allSymbols = await this.#cache.values();
		if (token.isCancellationRequested) {
			return [];
		}

		const normalizedQueryStr = query.toLowerCase();
		return allSymbols.flat().filter(symbolInformation => {
			return fuzzyContains(symbolInformation.name.toLowerCase(), normalizedQueryStr);
		});
	}

	public async provideDocumentSymbolInformation(document: ITextDocument, token: lsp.CancellationToken): Promise<MdWorkspaceSymbol[]> {
		const docSymbols = await this.#symbolProvider.provideDocumentSymbols(document, {}, token);
		if (token.isCancellationRequested) {
			return [];
		}
		return Array.from(this.#toSymbolInformation(document.uri, docSymbols));
	}

	*#toSymbolInformation(uri: string, docSymbols: readonly MdDocumentSymbol[]): Iterable<MdWorkspaceSymbol> {
		for (const symbol of docSymbols) {
			yield {
				name: symbol.name,
				headingLevel: symbol.headingLevel,
				kind: lsp.SymbolKind.String,
				location: { uri, range: symbol.selectionRange }
			};
			if (symbol.children) {
				yield* this.#toSymbolInformation(uri, symbol.children);
			}
		}
	}
}
