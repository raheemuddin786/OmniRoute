# Agent lessons

- Confirm upstream route shapes from a captured request before changing URLs (T2 image upload URL was changed to a guessed path that may 404).
- Don't add provider flags for fields the payload builder drops (T3 cache_control for claude-web was inert because buildClaudeWebPayload flattens to a single prompt string).
