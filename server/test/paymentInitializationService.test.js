const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const createPaymentInitializationService = require("../src/services/paymentInitializationService");

function makeRecord(overrides = {}) {
  const record = {
    _id: new mongoose.Types.ObjectId(),
    userId: "user-1",
    amount: 2500,
    subscriptionId: undefined,
    coinsPurchased: 0,
    status: "pending",
    initializationStatus: "initialized",
    reference: "uto_subscription_existing",
    authorizationUrl: "https://checkout.example/abc",
    accessCode: "access-abc",
    save: async () => {},
    toObject() {
      return {
        _id: this._id,
        userId: this.userId,
        amount: this.amount,
        subscriptionId: this.subscriptionId,
        coinsPurchased: this.coinsPurchased,
        status: this.status,
        initializationStatus: this.initializationStatus,
        reference: this.reference,
        authorizationUrl: this.authorizationUrl,
        accessCode: this.accessCode,
      };
    },
    ...overrides,
  };
  return record;
}

function baseInput(overrides = {}) {
  return {
    userId: "user-1",
    email: "buyer@example.com",
    amount: 2500,
    paymentType: "subscription",
    subscriptionId: "plan-1",
    metadata: { planId: "plan-1" },
    requestId: "stable-request-123",
    ...overrides,
  };
}

test("persists the Payment before calling Paystack with the persisted reference", async () => {
  const events = [];
  let created;
  const Payment = {
    findOne: async () => null,
    create: async (data) => {
      events.push("persist");
      created = makeRecord({
        ...data,
        initializationStatus: data.initializationStatus,
        authorizationUrl: undefined,
        accessCode: undefined,
      });
      created.save = async () => events.push("save");
      return created;
    },
  };
  const initializePayment = async (_email, _amount, _metadata, reference) => {
    events.push("paystack");
    assert.equal(created.reference, reference);
    assert.equal(created.initializationStatus, "attempting");
    return {
      reference,
      authorization_url: "https://checkout.example/new",
      access_code: "access-new",
    };
  };

  const createAndInitialize = createPaymentInitializationService({
    Payment,
    initializePayment,
  });
  const result = await createAndInitialize(baseInput());

  assert.deepEqual(events, ["persist", "paystack", "save"]);
  assert.equal(created.initializationStatus, "initialized");
  assert.match(created.reference, /^uto_subscription_[a-f0-9]{24}$/);
  assert.equal(result.authorization_url, "https://checkout.example/new");
  assert.equal(result.reused, false);
});

test("reuses an identical initialized pending checkout without calling Paystack", async () => {
  const existing = makeRecord({
    subscriptionId: "plan-1",
    amount: 2500,
    coinsPurchased: 0,
  });
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: {
      findOne: async () => existing,
      create: async () => {
        throw new Error("create must not be called");
      },
    },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  const result = await createAndInitialize(baseInput());
  assert.equal(result.reused, true);
  assert.equal(result.reference, existing.reference);
  assert.equal(initializeCalls, 0);
});

test("rejects a reused request ID with conflicting payment details", async () => {
  const existing = makeRecord({
    subscriptionId: "different-plan",
    amount: 2500,
    coinsPurchased: 0,
  });
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: { findOne: async () => existing },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) => error.status === 409 && /different payment details/.test(error.message)
  );
  assert.equal(initializeCalls, 0);
});

test("does not re-initialize an existing ambiguous Payment", async () => {
  const existing = makeRecord({
    subscriptionId: "plan-1",
    initializationStatus: "uncertain",
  });
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: { findOne: async () => existing },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) => error.status === 409 && error.recoveryRequired === true
  );
  assert.equal(initializeCalls, 0);
});

test("records an ambiguous Paystack result and returns the existing reference", async () => {
  let created;
  const Payment = {
    findOne: async () => null,
    create: async (data) => {
      created = makeRecord({
        ...data,
        authorizationUrl: undefined,
        accessCode: undefined,
      });
      created.save = async () => {};
      return created;
    },
  };
  const createAndInitialize = createPaymentInitializationService({
    Payment,
    initializePayment: async () => {
      throw new Error("socket timeout");
    },
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) =>
      error.status === 502 &&
      error.recoveryRequired === true &&
      error.reference === created.reference
  );
  assert.equal(created.initializationStatus, "uncertain");
  assert.match(created.initializationError, /socket timeout/);
});

test("returns a recovery response if the uncertain state cannot be persisted", async () => {
  let saveCalls = 0;
  const Payment = {
    findOne: async () => null,
    create: async (data) =>
      makeRecord({
        ...data,
        save: async () => {
          saveCalls += 1;
          throw new Error("database unavailable");
        },
      }),
  };
  const createAndInitialize = createPaymentInitializationService({
    Payment,
    initializePayment: async (_email, _amount, _metadata, reference) => ({
      reference,
      authorization_url: "https://checkout.example/new",
      access_code: "access-new",
    }),
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) => error.status === 503 && error.recoveryRequired === true
  );
  assert.equal(saveCalls, 2);
});

test("rejects missing idempotency keys before writing or calling Paystack", async () => {
  let writes = 0;
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: {
      findOne: async () => null,
      create: async () => {
        writes += 1;
      },
    },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  await assert.rejects(
    createAndInitialize(baseInput({ requestId: undefined })),
    (error) => error.status === 400
  );
  assert.equal(writes, 0);
  assert.equal(initializeCalls, 0);
});


test("does not retry when Paystack returns an incomplete or mismatched response", async () => {
  let created;
  const Payment = {
    findOne: async () => null,
    create: async (data) => {
      created = makeRecord({
        ...data,
        authorizationUrl: undefined,
        accessCode: undefined,
      });
      created.save = async () => {};
      return created;
    },
  };
  const createAndInitialize = createPaymentInitializationService({
    Payment,
    initializePayment: async () => ({
      reference: "different-reference",
      authorization_url: "https://checkout.example/new",
      access_code: "access-new",
    }),
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) =>
      error.status === 502 &&
      error.recoveryRequired === true &&
      error.reference === created.reference
  );
  assert.equal(created.initializationStatus, "uncertain");
});

test("does not call Paystack when the initial Payment persistence fails", async () => {
  const persistenceError = new Error("database write failed");
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: {
      findOne: async () => null,
      create: async () => {
        throw persistenceError;
      },
    },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  await assert.rejects(
    createAndInitialize(baseInput()),
    (error) => error === persistenceError
  );
  assert.equal(initializeCalls, 0);
});

test("recovers an idempotency race by reusing the winner's initialized checkout", async () => {
  const raced = makeRecord({
    subscriptionId: "plan-1",
    amount: 2500,
    coinsPurchased: 0,
  });
  let lookups = 0;
  let initializeCalls = 0;
  const createAndInitialize = createPaymentInitializationService({
    Payment: {
      findOne: async () => {
        lookups += 1;
        return lookups === 1 ? null : raced;
      },
      create: async () => {
        const error = new Error("duplicate key");
        error.code = 11000;
        throw error;
      },
    },
    initializePayment: async () => {
      initializeCalls += 1;
    },
  });

  const result = await createAndInitialize(baseInput());
  assert.equal(result.reused, true);
  assert.equal(result.reference, raced.reference);
  assert.equal(initializeCalls, 0);
});
