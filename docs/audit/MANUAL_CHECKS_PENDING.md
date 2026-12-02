# Manual Checks Pending

1. **Claude Web Image Upload**
   - **Steps**: Send a chat completion request with an image attachment to `claude-web/claude-sonnet-5-5`.
   - **Expected**: Image is extracted, uploaded, and passed through without being stubbed.

2. **Non-Chat Modality Guard (`lc-aieng`)**
   - **Steps**: Send an embedding or reranker request (`lc-aieng/BAAI/bge-reranker-v2-m3`) through the gateway.
   - **Expected**: `VisionBridgeGuardrail.preCall` returns `undefined` and does not reroute or modify the request.

3. **Stubbed-Image Gateway Warning**
   - **Steps**: Send an image to a text-only model (`cloudflare-playground/llama`) with no vision provider connected.
   - **Expected**: `VisionBridgeGuardrail.preCall` emits `meta.gatewayWarning` and `meta.stubbedImageCount: 1`.

4. **24-Hex Dedup Guard**
   - **Steps**: Send a message containing `[dedup:ref sha=51bc33e4bfef6cbe1fcb130f]` without a matching store entry.
   - **Expected**: `hasUnresolvedCcrMarkers()` returns `true` and rejects the unresolved marker.

5. **Instruction Adherence Migration**
   - **Steps**: Start the server and inspect `storage.sqlite` (`SELECT name FROM sqlite_master WHERE name='instruction_adherence_events'`).
   - **Expected**: `instruction_adherence_events` table and its 3 indexes exist.
