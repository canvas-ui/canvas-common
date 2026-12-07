import { WORKSPACE_STATUS_CODES } from '../config/constants.js';

export function createWorkspaceState() {
    return {
        crypto: null,
        withoutSecrets: false,
        // The key pair of a bucket whose credentials the server keeps (the
        // `serverCredentials` start option). Memory only: never written to the
        // config, a file or the environment of a child process.
        serverCredentials: null,
        protectionPromise: null,
        rootPath: null,
        configStore: null,
        logger: null,
        db: null,
        storedIndex: null,
        servicesStartPromise: null,
        // True from the moment a stopping workspace takes its storage services
        // down until that stop ends: nothing brings them back up in between.
        stoppingServices: false,
        storagePolicyService: null,
        trashOperations: null,
        mailIndex: null,
        mailRuntimeBinding: null,
        connectorIndex: null,
        connectorRuntimeBinding: null,
        tokens: null,
        members: null,
        status: WORKSPACE_STATUS_CODES.INACTIVE,
        startPromise: null,
        runtimeListeners: [],
        sessions: new Set(),
        configuredInferd: null,
        inferd: null,
        embedEligibilityPending: new Set(),
        inferdRegistered: false,
        embedStoreCount: 0
    };
}
