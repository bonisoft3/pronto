"""Bounded delivery schedules. Versions are source positions, never arrival times."""

from itertools import permutations


def minimize(history, fails):
    size = max(1, len(history) // 2)
    while size:
        for i in range(0, len(history), size):
            candidate = history[:i] + history[i + size:]
            if candidate and fails(candidate):
                history = candidate
                break
        else:
            size //= 2
    return history


def replay(deliveries, stale=False):
    latest = {}
    counts = []
    for position, reader, active in deliveries:
        if stale or position > latest.get(reader, (-1, False))[0]:
            latest[reader] = position, active
        counts.append(sum(value for _, value in latest.values()))
    return counts


def schedules():
    writes = [(1, "a", True), (2, "b", True), (3, "a", False), (4, "b", False)]
    for order in permutations(writes):
        for cut in range(1, len(order) + 1):
            # The last processed notification lost its acknowledgement.
            yield order[:cut] + order[cut - 1:]


def adversarial(check):
    changes, expected = [], []
    for index, deliveries in enumerate(schedules()):
        committed = []
        for event in deliveries:
            committed.append(event)
            reader = event[1]
            active = max(e for e in committed if e[1] == reader)[2]
            changes.append(((str(index), reader), active))
        expected.extend(replay(deliveries))
    check(changes, expected)

    def fails(h):
        return replay(h, stale=True) != replay(h)

    bad = next(h for h in schedules() if fails(h))
    minimal = minimize(bad, fails)
    if len(minimal) != 2 or not fails(minimal):
        raise AssertionError(minimal)
    print(index + 1, "schedules, minimized stale overwrite", minimal)
