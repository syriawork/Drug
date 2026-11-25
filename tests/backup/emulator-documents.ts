/**
 * Reads whole collections from the local Firestore emulator through its
 * documented admin bypass ("Authorization: Bearer owner").
 *
 * LOCAL EMULATOR ONLY. This is fixture/verification plumbing, never application
 * code and never a production credential. The backup verification must be able
 * to read `employee_ids`, which the security rules deny to every client, and it
 * must read exactly what Firestore persisted rather than what a repository
 * would project - so the check stays independent of the code under recovery.
 */

import { decodeFields } from '../../electron/services/firestore-codec';
import type { EmulatorHarness } from '../helpers/firestore-emulator-harness';
import type { RestoreDocument } from './dataset';

interface EmulatorListResponse {
  readonly documents?: readonly {
    readonly name: string;
    readonly fields?: Parameters<typeof decodeFields>[0];
  }[];
  readonly nextPageToken?: string;
}

/** Firestore's maximum page size; pagination continues until the token ends. */
const PAGE_SIZE = 300;

export async function listCollectionDocuments(
  harness: EmulatorHarness,
  collection: string,
): Promise<readonly RestoreDocument[]> {
  const documents: RestoreDocument[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
    if (pageToken !== undefined && pageToken.length > 0) {
      query.set('pageToken', pageToken);
    }
    const url = `${harness.documentsPrefix}/${collection}?${query.toString()}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: 'Bearer owner' },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 200) {
      throw new Error(
        `listing ${collection} failed: HTTP ${response.status} ${await response.text()}`,
      );
    }

    const parsed = (await response.json()) as EmulatorListResponse;
    for (const document of parsed.documents ?? []) {
      const id = document.name.slice(document.name.lastIndexOf('/') + 1);
      documents.push({ path: `${collection}/${id}`, data: { ...decodeFields(document.fields) } });
    }

    if (typeof parsed.nextPageToken !== 'string' || parsed.nextPageToken.length === 0) {
      return documents;
    }
    pageToken = parsed.nextPageToken;
  }

  throw new Error(`listing ${collection} did not terminate after 100 pages`);
}
