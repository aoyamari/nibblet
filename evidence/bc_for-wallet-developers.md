> ## Documentation Index
> Fetch the complete documentation index at: https://docs.base.org/llms.txt
> Use this file to discover all available pages before exploring further.

> ## Agent Instructions
> For the current source of truth, read https://docs.base.org/llms.txt and connect the Base docs MCP server at https://docs.base.org/mcp.

# Builder Codes for Wallet Developers

> Implement the dataSuffix capability in your wallet to enable Builder Code attribution.

## Overview

Wallet providers need to support the `dataSuffix` capability to enable attribution. This involves accepting the capability and appending the suffix to the calldata before signing.

**1. Support the dataSuffix Capability**

Your wallet should accept a `dataSuffix` object in the `capabilities` object of `wallet_sendCalls`.

```typescript DataSuffix capability type theme={null}
type DataSuffixCapability = {
  value: `0x${string}`;  // hex-encoded bytes provided by the app
  optional?: boolean;    // whether the capability is optional
}
```

**2. Append Suffix to Calldata**

When constructing the transaction or User Operation, extract the `dataSuffix` and append it to the calldata.

> [tab] EOA Transactions
>
> Append to `tx.data`.
>
> ```typescript apply-eoa-suffix.ts lines expandable wrap theme={null}
> // Minimal example for EOA
> function applySuffixToEOA<T extends { data?: `0x${string}` }>(
>   tx: T,
>   capabilities: { dataSuffix?: DataSuffixCapability },
> ) {
>   const suffix = capabilities.dataSuffix?.value;
>   if (!suffix) return tx;
>
>   return {
>     ...tx,
>     // Append suffix bytes to calldata (defaulting to 0x when tx.data is omitted)
>     data: `${tx.data ?? "0x"}${suffix.slice(2)}`,
>   };
> }
> ```

> [tab] ERC-4337 User Operations
>
> Append to `userOp.callData` (not the transaction-level calldata).
>
> ```typescript apply-user-operation-suffix.ts lines expandable wrap theme={null}
> // Minimal example for ERC-4337
> function applySuffixToUserOp<T extends { callData: `0x${string}` }>(
>   userOp: T,
>   capabilities: { dataSuffix?: DataSuffixCapability },
> ) {
>   const suffix = capabilities.dataSuffix?.value;
>   if (!suffix) return userOp;
>
>   return {
>     ...userOp,
>     // Append suffix bytes to the UserOp callData
>     callData: `${userOp.callData}${suffix.slice(2)}`,
>   };
> }
> ```

**3. Add Wallet Attribution (Optional)**

Wallets may also include their own attribution code by placing it ahead of the app's codes in a single ERC-8021 Schema 0 suffix.

* **No interaction required with apps:** The wallet handles this independently.
* **Multi-code support:** ERC-8021 natively supports multiple attribution codes.

**Example:**

```typescript Compose app and wallet attribution lines expandable wrap theme={null}
import { concatHex, hexToNumber, hexToString, size, sliceHex, stringToHex, toHex, type Hex } from "viem";

const ERC_8021_MARKER: Hex = "0x80218021802180218021802180218021";

// Combine the wallet's code with an app's ERC-8021 Schema 0 suffix into one suffix
export function composeDataSuffix(walletCode: string, appSuffix?: Hex): Hex {
  let prefix: Hex = "0x";
  let appCodes: string[] = [];

  if (appSuffix) {
    const byteLength = size(appSuffix);
    const hasMarker =
      byteLength >= 18 && sliceHex(appSuffix, -16).toLowerCase() === ERC_8021_MARKER;

    if (hasMarker) {
      const schemaId = hexToNumber(sliceHex(appSuffix, -17, -16));
      // Preserve non-Schema-0 suffixes (for example Schema 1 or 2) unchanged
      if (schemaId !== 0) return appSuffix;

      const codesLength = hexToNumber(sliceHex(appSuffix, -18, -17));
      // Return malformed Schema 0 suffixes unchanged
      if (byteLength < 18 + codesLength) return appSuffix;

      const suffixStart = byteLength - (18 + codesLength);
      if (suffixStart > 0) prefix = sliceHex(appSuffix, 0, suffixStart);
      const decoded =
        codesLength > 0 ? hexToString(sliceHex(appSuffix, -(18 + codesLength), -18)) : "";
      appCodes = decoded ? decoded.split(",") : [];
    } else {
      prefix = appSuffix;
    }
  }

  const codes = appCodes.includes(walletCode) ? appCodes : [walletCode, ...appCodes];
  const codesHex = stringToHex(codes.join(","));
  const codesLength = toHex(size(codesHex), { size: 1 });
  return concatHex([prefix, codesHex, codesLength, "0x00", ERC_8021_MARKER]);
}
```

For Schema 0 suffixes, this ensures both the app and the wallet receive onchain attribution. Suffixes using other schemas or malformed lengths are returned unchanged.
