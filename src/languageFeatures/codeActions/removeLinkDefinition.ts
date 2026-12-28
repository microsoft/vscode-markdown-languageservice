/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as l10n from '@vscode/l10n';
import * as lsp from 'vscode-languageserver-protocol';
import { MdLinkDefinition } from '../../types/documentLink.js';
import { rangeIntersects } from '../../types/range.js';
import { getDocUri, ITextDocument } from '../../types/textDocument.js';
import { WorkspaceEditBuilder } from '../../util/editBuilder.js';
import { DiagnosticCode } from '../diagnostics.js';
import { codeActionKindContains } from './util.js';

function canRemoveDefinition(link: MdLinkDefinition): boolean {
	// A whole-line deletion must not remove rendered text or a list item's marker.
	return !link.isInParagraph && link.container !== 'list';
}

export class MdRemoveLinkDefinitionCodeActionProvider {

	static readonly #removeUnusedDefTitle = l10n.t('Remove unused link definition');
	static readonly #removeDuplicateDefTitle = l10n.t('Remove duplicate link definition');

	*getActions(doc: ITextDocument, range: lsp.Range, context: lsp.CodeActionContext): Iterable<lsp.CodeAction> {
		if (!this.#isEnabled(context)) {
			return;
		}

		const unusedDiagnosticLines = new Set<number>();

		for (const diag of context.diagnostics) {
			if (diag.code === DiagnosticCode.link_unusedDefinition && diag.data && rangeIntersects(diag.range, range)) {
				const link = diag.data as MdLinkDefinition;
				if (canRemoveDefinition(link)) {
					yield this.#getRemoveDefinitionAction(doc, link, MdRemoveLinkDefinitionCodeActionProvider.#removeUnusedDefTitle);
				}
				unusedDiagnosticLines.add(link.source.range.start.line);
			}
		}

		for (const diag of context.diagnostics) {
			if (diag.code === DiagnosticCode.link_duplicateDefinition && diag.data && rangeIntersects(diag.range, range)) {
				const link = diag.data as MdLinkDefinition;
				if (canRemoveDefinition(link) && !unusedDiagnosticLines.has(link.source.range.start.line)) {
					yield this.#getRemoveDefinitionAction(doc, link, MdRemoveLinkDefinitionCodeActionProvider.#removeDuplicateDefTitle);
				}
			}
		}
	}

	#isEnabled(context: lsp.CodeActionContext): boolean {
		if (typeof context.only === 'undefined') {
			return true;
		}

		return context.only.some(kind => codeActionKindContains(lsp.CodeActionKind.QuickFix, kind));
	}

	#getRemoveDefinitionAction(doc: ITextDocument, definition: MdLinkDefinition, title: string): lsp.CodeAction {
		const builder = new WorkspaceEditBuilder();

		const range = definition.source.range;
		builder.replace(getDocUri(doc), lsp.Range.create(range.start.line, 0, range.end.line + 1, 0), '');

		return { title, kind: lsp.CodeActionKind.QuickFix, edit: builder.getEdit() };
	}
}
