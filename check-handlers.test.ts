import { assertEquals } from "jsr:@std/assert@1.0.13";
import { evaluateHandlerAtomicity, type HandlerEntity } from "./check-handlers.ts";

const entities: Record<string, HandlerEntity> = {
  CardSet: { table: "card_set", durability: "offline" },
  Flashcard: { table: "flashcard", durability: "live" },
  TrashItem: { table: "trash_item", durability: "live" },
  TrackRequest: { table: "track_request", durability: "live" },
  PrintConfig: { table: "print_config", durability: "tab" },
  PlaySession: { table: "play_session", durability: "tab" },
};

const violations = (code: string, property?: string) =>
  evaluateHandlerAtomicity([{ path: "shell/handlers/test.js", code }], entities)
    .filter((o) => o.status === "violation" && (!property || o.property === property));

Deno.test("single server table with local writes before and after passes", () => {
  const code = `({ event }) => {
    return {
      updates: [
        { op: "patch", entity: "play_session", id: "session", row: {} },
        { op: "put", entity: "card_set", id: "d1", row: {} },
        { op: "put", entity: "card_set", id: "d2", row: {} },
        { op: "patch", entity: "print_config", id: "press", row: {} },
      ],
    };
  }`;
  assertEquals(violations(code).length, 0);
});

Deno.test("mutually exclusive branches writing different server tables pass", () => {
  const code = `({ event }) => {
    if (event.command === "delete-item") {
      return { updates: [{ op: "delete", entity: "trash_item", id: event.id }] };
    }
    if (event.command === "delete-request") {
      return { updates: [{ op: "delete", entity: "track_request", id: event.id }] };
    }
    return { updates: [] };
  }`;
  assertEquals(violations(code).length, 0);
});

Deno.test("mutually exclusive helper spreads via length check pass", () => {
  const code = `({ event }) => {
    const first = () => [{ op: "put", entity: "trash_item", id: "1", row: {} }];
    const second = () => [{ op: "put", entity: "track_request", id: "2", row: {} }];
    const a = first();
    const b = a.length ? [] : second();
    return { updates: [...a, ...b, { op: "patch", entity: "print_config", id: "c", row: {} }] };
  }`;
  assertEquals(violations(code).length, 0);
});

Deno.test("inline reply writing multiple server tables fails H1", () => {
  const code = `() => ({
    updates: [
      { op: "put", entity: "card_set", id: "d1", row: {} },
      { op: "put", entity: "flashcard", id: "c1", row: {} },
    ],
  })`;
  assertEquals(violations(code, "handler-single-server-table").length, 1);
});

Deno.test("accumulated push reply writing multiple server tables fails H1", () => {
  const code = `() => {
    const updates = [];
    updates.push({ op: "put", entity: "card_set", id: "d1", row: {} });
    updates.push({ op: "put", entity: "flashcard", id: "c1", row: {} });
    return { updates };
  }`;
  assertEquals(violations(code, "handler-single-server-table").length, 1);
});

Deno.test("local write interleaved between server writes fails H2", () => {
  const code = `() => ({
    updates: [
      { op: "put", entity: "flashcard", id: "c1", row: {} },
      { op: "patch", entity: "print_config", id: "press", row: {} },
      { op: "put", entity: "flashcard", id: "c2", row: {} },
    ],
  })`;
  assertEquals(violations(code, "handler-server-write-batching").length, 1);
});

Deno.test("push helper injecting local write between server writes fails H2", () => {
  const code = `() => {
    const serverEntities = new Set(["flashcard"]);
    const pushServerUpdate = (arr, u) => {
      if (arr.length > 0 && serverEntities.has(arr[arr.length - 1].entity)) {
        arr.push({ op: "patch", entity: "print_config", id: "press", row: {} });
      }
      arr.push(u);
    };
    const updates = [];
    pushServerUpdate(updates, { op: "put", entity: "flashcard", id: "c1", row: {} });
    pushServerUpdate(updates, { op: "put", entity: "flashcard", id: "c2", row: {} });
    return { updates };
  }`;
  assertEquals(violations(code, "handler-server-write-batching").length, 1);
});

Deno.test("loop pushing server then local write per iteration fails H2", () => {
  const mixed = `({ event }) => {
    const updates = [];
    for (const id of event.ids) {
      updates.push({ op: "put", entity: "flashcard", id, row: {} });
      updates.push({ op: "patch", entity: "print_config", id: "press", row: {} });
    }
    return { updates };
  }`;
  assertEquals(violations(mixed, "handler-server-write-batching").length, 1);

  const batched = `({ event }) => {
    const updates = [];
    for (const id of event.ids) {
      updates.push({ op: "put", entity: "flashcard", id, row: {} });
    }
    return { updates };
  }`;
  assertEquals(violations(batched).length, 0);
});

Deno.test("conditional reply in return or expression-bodied arrow fails H1", () => {
  const returned = `({ event }) => {
    return event.ok
      ? { updates: [{ op: "put", entity: "card_set", id: "d1", row: {} }, { op: "put", entity: "flashcard", id: "c1", row: {} }] }
      : { updates: [] };
  }`;
  assertEquals(violations(returned, "handler-single-server-table").length, 1);

  const exprArrow = `({ event }) => event.ok
    ? { updates: [{ op: "put", entity: "card_set", id: "d1", row: {} }, { op: "put", entity: "flashcard", id: "c1", row: {} }] }
    : { updates: [] }`;
  assertEquals(violations(exprArrow, "handler-single-server-table").length, 1);

  const bound = `({ event }) => {
    const reply = event.ok
      ? { updates: [{ op: "put", entity: "card_set", id: "d1", row: {} }, { op: "put", entity: "flashcard", id: "c1", row: {} }] }
      : { updates: [] };
    return reply;
  }`;
  assertEquals(violations(bound, "handler-single-server-table").length, 1);
});

Deno.test("reply helpers evaluate returned updates with bound arguments", () => {
  const zeroArg = `() => {
    const reply = () => ({
      updates: [
        { op: "put", entity: "card_set", id: "d1", row: {} },
        { op: "put", entity: "flashcard", id: "c1", row: {} },
      ],
    });
    return reply();
  }`;
  assertEquals(violations(zeroArg, "handler-single-server-table").length, 1);

  const appended = `() => {
    const wrap = (arr) => ({ updates: [...arr, { op: "put", entity: "flashcard", id: "c1", row: {} }] });
    return wrap([{ op: "put", entity: "card_set", id: "d1", row: {} }]);
  }`;
  assertEquals(violations(appended, "handler-single-server-table").length, 1);
});

Deno.test("mutually exclusive pushes to separate arrays stay correlated", () => {
  const code = `({ event }) => {
    const a = [];
    const b = [];
    if (event.ok) {
      a.push({ op: "put", entity: "card_set", id: "d1", row: {} });
    } else {
      b.push({ op: "put", entity: "flashcard", id: "c1", row: {} });
    }
    return { updates: [...a, ...b] };
  }`;
  assertEquals(violations(code).length, 0);
});

Deno.test("unshift prepends writes in order for H1 and H2", () => {
  const h1 = `() => {
    const updates = [{ op: "put", entity: "card_set", id: "d1", row: {} }];
    updates.unshift({ op: "put", entity: "flashcard", id: "c1", row: {} });
    return { updates };
  }`;
  assertEquals(violations(h1, "handler-single-server-table").length, 1);

  const okLocalPrefix = `() => {
    const updates = [{ op: "put", entity: "flashcard", id: "c1", row: {} }];
    updates.unshift({ op: "patch", entity: "print_config", id: "press", row: {} });
    return { updates };
  }`;
  assertEquals(violations(okLocalPrefix).length, 0);

  const h2 = `() => {
    const updates = [
      { op: "patch", entity: "print_config", id: "press", row: {} },
      { op: "put", entity: "flashcard", id: "c2", row: {} },
    ];
    updates.unshift({ op: "put", entity: "flashcard", id: "c1", row: {} });
    return { updates };
  }`;
  assertEquals(violations(h2, "handler-server-write-batching").length, 1);
});

Deno.test("identical writes in both if/else branches are retained", () => {
  const code = `({ event }) => {
    const updates = [];
    if (event.ok) {
      updates.push({ op: "put", entity: "card_set", id: "d1", row: { a: 1 } });
    } else {
      updates.push({ op: "put", entity: "card_set", id: "d1", row: { a: 2 } });
    }
    updates.push({ op: "put", entity: "flashcard", id: "c1", row: {} });
    return { updates };
  }`;
  assertEquals(violations(code, "handler-single-server-table").length, 1);
});

Deno.test("single interleaving helper call on empty array passes H2", () => {
  const code = `() => {
    const serverEntities = new Set(["flashcard"]);
    const pushServerUpdate = (arr, u) => {
      if (arr.length > 0 && serverEntities.has(arr[arr.length - 1].entity)) {
        arr.push({ op: "patch", entity: "print_config", id: "press", row: {} });
      }
      arr.push(u);
    };
    const updates = [];
    pushServerUpdate(updates, { op: "put", entity: "flashcard", id: "c1", row: {} });
    return { updates };
  }`;
  assertEquals(violations(code, "handler-server-write-batching").length, 0);
});
