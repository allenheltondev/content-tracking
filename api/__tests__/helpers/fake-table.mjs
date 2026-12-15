// A small in-memory stand-in for the single table, for tests that need real
// conditional-write and transaction behaviour instead of scripted responses.
// It understands the expression shapes the domain layer writes: conditions
// built from attribute_exists / attribute_not_exists / equality joined with
// AND, OR and parentheses, SET and REMOVE updates, and equality filters.
//
// GSI1 is eventually consistent in DynamoDB. freezeIndex() makes index
// queries answer from a snapshot, so a test can show what a reader sees
// before the index catches up. Table reads are always current.

const keyOf = ({ pk, sk }) => `${pk}|${sk}`;

function conditionFailed() {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

function evaluate(expression, item, names = {}, values = {}) {
  const tokens = expression.match(/attribute_not_exists|attribute_exists|AND|OR|[()=]|[#:]?[\w.#]+/g) ?? [];
  let i = 0;
  const attr = (token) => {
    const path = token.split(".").map((part) => names[part] ?? part);
    return path.reduce((value, part) => (value == null ? undefined : value[part]), item ?? undefined);
  };
  const atom = () => {
    const token = tokens[i++];
    if (token === "(") {
      const inner = or();
      i++; // ")"
      return inner;
    }
    if (token === "attribute_exists" || token === "attribute_not_exists") {
      i++; // "("
      const present = attr(tokens[i++]) !== undefined;
      i++; // ")"
      return token === "attribute_exists" ? present : !present;
    }
    i++; // "="
    return attr(token) === values[tokens[i++]];
  };
  const and = () => {
    let result = atom();
    while (tokens[i] === "AND") { i++; const next = atom(); result = result && next; }
    return result;
  };
  const or = () => {
    let result = and();
    while (tokens[i] === "OR") { i++; const next = and(); result = result || next; }
    return result;
  };
  return or();
}

function applyUpdate(item, expression, names = {}, values = {}) {
  const next = structuredClone(item);
  const [setPart, removePart] = expression.replace(/^SET\s+/, "").split(/\s+REMOVE\s+/);
  const target = (path) => {
    const parts = path.trim().split(".").map((part) => names[part] ?? part);
    let node = next;
    for (const part of parts.slice(0, -1)) node = node[part] ??= {};
    return [node, parts.at(-1)];
  };
  for (const clause of setPart.split(",").map((c) => c.trim()).filter(Boolean)) {
    const [path, value] = clause.split("=").map((c) => c.trim());
    const [node, leaf] = target(path);
    node[leaf] = values[value];
  }
  for (const path of (removePart ?? "").split(",").map((c) => c.trim()).filter(Boolean)) {
    const [node, leaf] = target(path);
    delete node[leaf];
  }
  return next;
}

export function createFakeTable() {
  const rows = new Map();
  let frozenIndex = null;

  const check = (op) => {
    if (!op.ConditionExpression) return true;
    const key = op.Key ?? op.Item;
    return evaluate(op.ConditionExpression, rows.get(keyOf(key)), op.ExpressionAttributeNames, op.ExpressionAttributeValues);
  };
  const write = {
    Put: (op) => rows.set(keyOf(op.Item), structuredClone(op.Item)),
    Delete: (op) => rows.delete(keyOf(op.Key)),
    Update: (op) => {
      const current = rows.get(keyOf(op.Key)) ?? { ...op.Key };
      const updated = applyUpdate(current, op.UpdateExpression, op.ExpressionAttributeNames, op.ExpressionAttributeValues);
      rows.set(keyOf(op.Key), updated);
      return updated;
    },
  };

  async function send(command) {
    const input = command.input;
    switch (command.constructor.name) {
      case "GetCommand": {
        const item = rows.get(keyOf(input.Key));
        return { Item: item ? structuredClone(item) : undefined };
      }
      case "PutCommand":
        if (!check(input)) throw conditionFailed();
        write.Put(input);
        return {};
      case "DeleteCommand":
        if (!check(input)) throw conditionFailed();
        write.Delete(input);
        return {};
      case "UpdateCommand": {
        if (!check(input)) throw conditionFailed();
        const updated = write.Update(input);
        return { Attributes: structuredClone(updated) };
      }
      case "TransactWriteCommand": {
        const ops = input.TransactItems.map((entry) => Object.entries(entry)[0]);
        const passed = ops.map(([, op]) => check(op));
        if (passed.includes(false)) {
          const err = new Error("Transaction cancelled");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = passed.map((ok) => ({ Code: ok ? "None" : "ConditionalCheckFailed" }));
          throw err;
        }
        for (const [kind, op] of ops) write[kind](op);
        return {};
      }
      case "BatchWriteCommand":
        for (const requests of Object.values(input.RequestItems)) {
          for (const request of requests) {
            if (request.DeleteRequest) write.Delete(request.DeleteRequest);
            if (request.PutRequest) write.Put(request.PutRequest);
          }
        }
        return {};
      case "QueryCommand": {
        const v = input.ExpressionAttributeValues;
        const onIndex = input.IndexName === "GSI1";
        const source = onIndex && frozenIndex ? frozenIndex : [...rows.values()];
        let items = source.filter((row) => (onIndex
          ? row.gsi1pk === v[":pk"]
          : row.pk === v[":pk"] && (v[":prefix"] === undefined || row.sk.startsWith(v[":prefix"]))));
        if (input.FilterExpression) {
          items = items.filter((row) => evaluate(input.FilterExpression, row, input.ExpressionAttributeNames, v));
        }
        const sortKey = onIndex ? "gsi1sk" : "sk";
        items.sort((a, b) => String(a[sortKey]).localeCompare(String(b[sortKey])));
        if (input.ScanIndexForward === false) items.reverse();
        return { Items: structuredClone(items) };
      }
      default:
        throw new Error(`fake table: unsupported ${command.constructor.name}`);
    }
  }

  return {
    send,
    // Seeds a row directly, as a script or an older version of the app would.
    seed(item) { rows.set(keyOf(item), structuredClone(item)); },
    get(pk, sk) { return rows.get(keyOf({ pk, sk })); },
    rows() { return [...rows.values()]; },
    freezeIndex() { frozenIndex = structuredClone([...rows.values()]); },
    thawIndex() { frozenIndex = null; },
  };
}
