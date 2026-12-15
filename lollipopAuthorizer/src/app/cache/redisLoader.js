let redisModule = null;

function loadCreateClient() {
    if (!redisModule) {
        redisModule = import("redis").catch((err) => {
            redisModule = null;
            throw err;
        });
    }
    return redisModule.then((module) => module.createClient);
}

export { loadCreateClient };
