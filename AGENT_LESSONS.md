# Agent lessons

2027-01-02 · sse: confirm upstream route shapes from a captured request before changing URLs (image upload URL was changed to an unverified path `/api/{orgId}/upload`; reverted to documented `/api/organizations/{orgId}/chat_conversations/{convId}/wiggle/upload-file`).
2027-01-02 · sse: don't add provider flags for fields the payload builder drops (cache_control for claude-web was inert because buildClaudeWebPayload flattens to a single prompt string).
2027-01-02 · tests: mutation check can leave product code reverted in the working tree → restore with git checkout and confirm git status is clean before finishing.
