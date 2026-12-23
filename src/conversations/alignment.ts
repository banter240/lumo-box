 * 1. Count stored semantic IDs (cached on messages)
    const keyOf = (msg: MessageForStore): string =>
        `${persistableRole(msg.role)}:${semanticIdOf(msg)}`;

    // Counts, not a set: a repeated message (the user typing "." twice) has
    // the same semantic id both times, and a set would treat the second
    // occurrence as already stored and drop the turn — the store then lags
    // the client by one message for the rest of the conversation.
    const storedKeyCounts = new Map<string, number>();
            const key = `${persistableRole(msg.role)}:${msg.semanticId}`;
            storedKeyCounts.set(key, (storedKeyCounts.get(key) ?? 0) + 1);
    // key format the map uses), consuming one stored occurrence per matched
    // incoming message.
    const remaining = new Map(storedKeyCounts);
        const key = keyOf(incoming[i]);
        const left = remaining.get(key) ?? 0;
        if (left > 0) {
            remaining.set(key, left - 1);
    // Everything after the positional match is filtered by occurrence count,
    // growing the store faster than the client view. Consuming stored
    // occurrences keeps genuinely-new messages in order and drops client
    // replays of messages the store already has elsewhere — while still
    // appending a repeat the store has no spare occurrence for.
    //    is all we have, filtering would wrongly swallow legitimate
        const key = keyOf(msg);
        const left = remaining.get(key) ?? 0;
        if (left > 0) {
            remaining.set(key, left - 1);
            continue;
        }
