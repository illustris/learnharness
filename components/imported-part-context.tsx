"use client";

import { createContext, useContext } from "react";

/** A host-owned presentation boundary, never inferred from archived payloads. */
export const ImportedPartContext = createContext(false);

export function useImportedPart(part?: { imported?: boolean }): boolean {
	return useContext(ImportedPartContext) || part?.imported === true;
}
