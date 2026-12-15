import { expect } from "chai";
import { createClient } from "redis";
import { loadCreateClient } from "../../app/cache/redisLoader.js";

describe("redisLoader", () => {
    it("restituisce createClient di redis, importato una volta sola", async () => {
        const first = await loadCreateClient();
        const second = await loadCreateClient();

        expect(first).to.equal(createClient);
        expect(second).to.equal(first);
    });
});
