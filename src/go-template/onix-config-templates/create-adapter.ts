import yaml from "js-yaml";

export interface AdapterParams {
    domain: string;
    version: string;
    port: number;
    redisAddress: string; // in host:port format
    configServiceURL: string;
    mockServiceURL: string;
    recorderServiceHTTP_URL: string;
    recorderServiceGRPC_URL: string;
    transactionProperties?: any;
}

const ALL_ACTIONS = [
    "search",
    "on_search",
    "select",
    "on_select",
    "init",
    "on_init",
    "confirm",
    "on_confirm",
    "status",
    "on_status",
    "update",
    "on_update",
    "cancel",
    "on_cancel",
    "track",
    "on_track",
    "issue",
    "on_issue",
    "on_issue_status",
    "issue_status",
    "recon",
    "on_recon",
    "rating",
    "on_rating",
    "catalog_rejection",
    "support",
    "on_support",
    "receiver_recon",
    "on_receiver_recon",
];

export function createAdapterFiles(params: AdapterParams) {
    const files: { path: string; content: string }[] = [];
    files.push({
        path: "./adapter.yaml",
        content: yaml.dump(createAdapterYaml(params)),
    });
    files.push({
        path: "./form_router.yaml",
        content: yaml.dump(createFormRouter(params)),
    });
    files.push({
        path: "./gcr_router.yaml",
        content: yaml.dump(createGcrRouter(params)),
    });
    files.push({
        path: "./mock_router.yaml",
        content: yaml.dump(createMockRouter(params)),
    });
    files.push({
        path: "./np_router.yaml",
        content: yaml.dump(createNpRouter(params)),
    });
    files.push({
        path: "./mock_no_config.yaml",
        content: yaml.dump(createMockNoConfig(params)),
    });
    files.push({
        path: "./np_no_config.yaml",
        content: yaml.dump(createNpNoConfig(params)),
    });
    if (params.transactionProperties) {
        files.push({
            path: "./transaction_properties.yaml",
            content: yaml.dump(params.transactionProperties),
        });
    }
    return files;
}

function createAdapterYaml(params: AdapterParams) {
    let httpClientConfig = {
        maxIdleConns: 1000,
        maxIdleConnsPerHost: 200,
        idleConnTimeout: "300s",
        responseHeaderTimeout: "20s",
    };
    const schemaPlugin = {
        id: "schemavalidator",
        config: {
            schemaDir: "./schemas",
        },
    };

    const cachePlugin = {
        id: "cache",
        config: {
            addr: params.redisAddress,
        },
    };

    const keymanger = {
        id: "keymanager",
    };

    const ondcValidatorPlugin = {
        id: "ondcvalidator",
        config: {
            stateFullValidations: true,
            debugMode: false,
        },
    };

    const signValidatorPlugin = {
        id: "signvalidator",
    };

    const ondcWorkbenchPlugin = (role: string, type: string) => {
        const data = {
            id: "workbench",
            config: {
                protocolVersion: params.version,
                protocolDomain: params.domain,
                moduleRole: role,
                moduleType: type,
                configServiceURL: params.configServiceURL,
                mockServiceURL: params.mockServiceURL,
                ...(params.transactionProperties !== undefined && {
                    transactionPropertiesPath:
                        "./config/transaction_properties.yaml",
                }),
            },
        };

        return data;
    };

    // Handler for the public GET /callback endpoint — mirrors the Node
    // api-service's GET {base}/buyer/callback. The callbackredirect middleware
    // derives its own subscriberUrl, looks up redirection_url:{subscriberUrl},
    // writes form_completed:{sessionId}, and issues an immediate HTTP 302 back to
    // the workbench. It is GET-only (any other method gets 405) and short-circuits
    // every request, so there are no steps on this handler.
    const callbackHandler = {
        type: "std",
        role: "bap",
        httpClientConfig: httpClientConfig,
        plugins: {
            middleware: [
                {
                    id: "callbackredirect",
                    config: {
                        addr: params.redisAddress,
                    },
                },
            ],
        },
        steps: [],
    };

    const receiverHandler = (role: string, type: string) => {
        return {
            type: "std",
            role: role.toLowerCase(),
            httpClientConfig: httpClientConfig,
            plugins: {
                cache: cachePlugin,
                keyManager: keymanger,
                middleware: [
                    { id: "encryptionmiddleware" },
                    getMiddlwarePlugin("np_no_config"),
                ],
                router: getRounterPlugin("np_router"),
                schemaValidator: schemaPlugin,
                ondcValidator: ondcValidatorPlugin,
                ondcWorkbench: ondcWorkbenchPlugin(
                    role.toUpperCase(),
                    type.toLowerCase(),
                ),
                signValidator: signValidatorPlugin,
            },
            steps: [
                "ondcWorkbenchReceiver",
                "addRoute",
                "validateSchema",
                "validateOndcPayload",
                "ondcWorkbenchValidateContext",
                "validateSign",
                "validateOndcCallSave",
            ],
        };
    };

    const mockHandler = {
        type: "std",
        role: "bpp",
        httpClientConfig: httpClientConfig,
        plugins: {
            cache: cachePlugin,
            keyManager: keymanger,
            middleware: [getMiddlwarePlugin("mock_no_config")],
            transportWrapper: {
                id: "outgoingencryptionmiddleware",
            },
            router: getRounterPlugin("mock_router"),
            schemaValidator: schemaPlugin,
            ondcValidator: ondcValidatorPlugin,
            ondcWorkbench: ondcWorkbenchPlugin("BAP", "caller"),
            signer: {
                id: "signer",
            },
        },
        steps: [
            "ondcWorkbenchReceiver",
            "addRoute",
            "validateSchema",
            "ondcWorkbenchValidateContext",
            "sign",
            "validateOndcCallSave",
        ],
    };

    let adapterConfig = {
        appName: `workbench-onix-${params.domain}-${params.version}`,
        log: {
            level: "debug",
            destinations: [{ type: "stdout" }],
            contextKeys: [
                "transaction_id",
                "message_id",
                "subscriber_id",
                "module_id",
            ],
        },
        http: {
            port: params.port,
            timeout: {
                read: 30,
                write: 30,
                idle: 30,
            },
        },
        pluginManager: {
            root: "./plugins",
        },
        modules: [
            {
                name: "formReceiver",
                path: `/api-service/${params.domain}/${params.version}/form/html-form`,
                handler: {
                    type: "std",
                    role: "bap",
                    httpClientConfig: httpClientConfig,
                    plugins: {
                        router: getRounterPlugin("form_router"),
                    },
                    steps: ["addRoute"],
                },
            },
            // GCR compliance: the seller app's on-demand catalogue pull. Not a
            // Beckn call: its signature is checked against the registry, as for
            // every call, and it is proxied to the mock.
            {
                name: "gcrPullReceiver",
                path: `/api-service/${params.domain}/${params.version}/gcr/mgmt/api/v1/catalog/pull`,
                handler: {
                    type: "std",
                    role: "bap",
                    httpClientConfig: httpClientConfig,
                    plugins: {
                        cache: cachePlugin,
                        keyManager: keymanger,
                        signValidator: signValidatorPlugin,
                        router: getRounterPlugin("gcr_router"),
                    },
                    steps: ["validateSign", "addRoute"],
                },
            },
            {
                name: "standaloneValidator",
                path: `/api-service/${params.domain}/${params.version}/test/`,
                handler: {
                    type: "std",
                    role: "bap",
                    httpClientConfig: httpClientConfig,
                    plugins: {
                        schemaValidator: schemaPlugin,
                        ondcValidator: {
                            id: "ondcvalidator",
                            config: {
                                stateFullValidations: false,
                                debugMode: false,
                            },
                        },
                    },
                    steps: ["validateSchema", "validateOndcPayload"],
                },
            },
            {
                name: "callbackReceiverBuyer",
                path: `/api-service/${params.domain}/${params.version}/buyer/callback`,
                handler: callbackHandler,
            },
            {
                name: "callbackReceiverSeller",
                path: `/api-service/${params.domain}/${params.version}/seller/callback`,
                handler: callbackHandler,
            },
            {
                name: "BapTxnReceiver",
                path: `/api-service/${params.domain}/${params.version}/seller/`,
                handler: receiverHandler("BAP", "receiver"),
            },
            {
                name: "BppTxnReceiver",
                path: `/api-service/${params.domain}/${params.version}/buyer/`,
                handler: receiverHandler("BPP", "receiver"),
            },
            {
                name: "mockTxnCaller",
                path: `/api-service/${params.domain}/${params.version}/mock/`,
                handler: mockHandler,
            },
        ],
    };

    return adapterConfig;
}

export function createFormRouter(params: AdapterParams) {
    return {
        routingRules: [
            {
                domain: params.domain,
                version: params.version,
                targetType: "url",
                target: {
                    url: `${params.recorderServiceHTTP_URL}/html-form`,
                    excludeAction: true,
                },
                endpoints: ["html-form"],
            },
        ],
    };
}

// The pull body has no Beckn context, so its rule is written for "*".
function createGcrRouter(params: AdapterParams) {
    return {
        routingRules: [
            {
                domain: "*",
                version: "*",
                targetType: "url",
                target: {
                    url: `${params.mockServiceURL}/${params.domain}/${params.version}/gcr/pull`,
                    excludeAction: true,
                },
                actAsProxy: true,
                endpoints: ["pull"],
            },
        ],
    };
}

function createMockRouter(params: AdapterParams) {
    return {
        routingRules: [
            {
                domain: params.domain,
                version: params.version,
                targetType: "jsonPath",
                target: {
                    jsonPath: "$.cookies.subscriber_url",
                },
                actAsProxy: true,
                endpoints: ALL_ACTIONS,
            },
        ],
    };
}

function createNpRouter(params: AdapterParams) {
    return {
        routingRules: [
            {
                domain: params.domain,
                version: params.version,
                targetType: "jsonPath",
                target: {
                    jsonPath: "$.cookies.mock_url",
                },
                actAsProxy: false,
                endpoints: ALL_ACTIONS,
            },
        ],
    };
}

export function createMockNoConfig(params: AdapterParams) {
    return {
        transport: "grpc",
        grpc_target: params.recorderServiceGRPC_URL,
        grpc_insecure: true,
        grpc_method: "/beckn.audit.v1.AuditService/LogEvent",
        grpc_timeout_ms: 5000,
        async: false,
        remap: {
            payload_id: "uuid()",
            transaction_id: "$.requestBody.context.transaction_id",
            message_id: "$.requestBody.context.message_id",
            subscriber_url: "$.ctx.cookies.subscriber_url",
            action: "$.requestBody.context.action",
            timestamp: "$.requestBody.context.timestamp",
            api_name: "$.requestBody.context.action",
            status_code: "$.ctx.status",
            ttl_seconds: "$.ctx.cookies.ttl_seconds",
            cache_ttl_seconds: 0,
            is_mock: true,
            session_id: "$.ctx.cookies.session_id",
            req_headers: "$.ctx.headers_all",
        },
    };
}

export function createNpNoConfig(params: AdapterParams) {
    return {
        transport: "grpc",
        grpc_target: params.recorderServiceGRPC_URL,
        grpc_insecure: true,
        grpc_method: "/beckn.audit.v1.AuditService/LogEvent",
        grpc_timeout_ms: 5000,
        async: false,
        remap: {
            payload_id: "uuid()",
            transaction_id: "$.requestBody.context.transaction_id",
            message_id: "$.requestBody.context.message_id",
            subscriber_url: "$.ctx.cookies.subscriber_url",
            action: "$.requestBody.context.action",
            timestamp: "$.requestBody.context.timestamp",
            api_name: "$.requestBody.context.action",
            status_code: "$.ctx.status",
            ttl_seconds: "$.ctx.cookies.ttl_seconds",
            cache_ttl_seconds: 0,
            is_mock: false,
            session_id: "$.ctx.cookies.session_id",
            req_headers: "$.ctx.headers_all",
        },
    };
}

export function getRounterPlugin(routerName: string) {
    return {
        id: "router",
        config: {
            routingConfig: `./config/${routerName}.yaml`,
        },
    };
}

export function getMiddlwarePlugin(middlewareName: string) {
    return {
        id: "networkobservability",
        config: {
            configPath: `./config/${middlewareName}.yaml`,
        },
    };
}
