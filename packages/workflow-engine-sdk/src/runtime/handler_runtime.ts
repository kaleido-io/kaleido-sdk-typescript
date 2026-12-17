// Copyright © 2026 Kaleido, Inc.
//
// SPDX-License-Identifier: Apache-2.0
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.


import https from 'https';
import { IncomingMessage } from 'http';
import { Transform } from 'stream';
import WebSocket, { ClientOptions, WebSocketServer } from 'ws';
import { backOff } from 'exponential-backoff';
import {
  WSMessageType,
  WSHandlerType,
  WSHandlerEnvelope,
  WSHandleTransactions,
  WSHandleTransactionsResult,
  WSEventSourceConfig,
  WSListenerPollResult,
  WSEventProcessorBatchResult,
  WSEventProcessorBatchRequest,
  ServiceProxyResponse,
  RequestContext,
  ProviderServices,
  HandlerRegistrationSettings,
} from '../types/core';
import {
  Handler,
  TransactionHandler,
  EventSource,
  EventProcessor,
} from '../interfaces/handlers';
import { EngineClient } from './engine_client';
import { WSProxyAdapter } from '../service/ws_proxy_adapter';
import { newLogger } from '@kaleido-io/core-sdk/log';
import { formatError, getErrorMessage } from '../utils/errors';
import { newError, SDKErrors } from '../i18n/errors';

const log = newLogger('handler_runtime');

/**
 * outbound mode connects to the configured URL via a WebSocket connection
 * inbound mode creates a websocket server and waits for connections
 */
export enum HandlerRuntimeMode {
  OUTBOUND = 'outbound',
  INBOUND = 'inbound',
}

/** Default listen port for inbound WebSocket server when `server.port` is omitted. */
export const DEFAULT_INBOUND_WS_PORT = 6000;

/** The longest delay setTimeout supports (about 24.8 days). */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function resolveInboundListenPort(port?: number): number {
  return port ?? DEFAULT_INBOUND_WS_PORT;
}

/**
 * Server config for inbound mode (app creates WebSocket server).
 * Matches WorkflowEngineClientConfig.server.
 */
export interface ServerConfig {
  address: string;
  /** Defaults to 6000 when omitted. */
  port?: number;
  tls?: {
    enabled: boolean;
    ca?: Buffer;
    cert?: Buffer;
    key?: Buffer;
  };
}

/**
 * Configuration for the handler runtime
 */
export interface HandlerRuntimeConfig {
  // Outbound: websocket URL of the workflow engine (client connects to engine)
  url?: string;
  // Inbound: create WebSocket server on address/port (engine connects to app)
  server?: ServerConfig;
  // Provider name is the name of the provider
  providerName: string;
  // Provider metadata is used to identify the provider to the workflow engine
  providerMetadata?: Record<string, string>;
  // Auth token is used to authenticate the client to the workflow engine
  authToken?: string;
  // Auth header name is used to authenticate the client to the workflow engine
  authHeaderName?: string;
  // Headers are used to add additional headers to the websocket connection
  headers?: Record<string, string>;
  // Options are used to pass additional options to the websocket connection (outbound)
  options?: ClientOptions;
  // Reconnect delay is the delay before reconnecting to the workflow engine
  reconnectDelay?: number;
  // Max attempts is the maximum number of attempts to reconnect to the workflow engine
  maxAttempts?: number;
  // Ping interval is the interval between ping messages (default: 30s)
  pingIntervalMs?: number;
  // Pong timeout is the timeout for pong response (default: 10s)
  pongTimeoutMs?: number;
}

/** Longest wait between reconnect loops once one has run out of attempts. */
const MAX_RECONNECT_RETRY_DELAY_MS = 30_000;

/**
 * Internal runtime that manages WebSocket connection and handler lifecycle.
 */
export class HandlerRuntime {
  private ws?: WebSocket;
  // WebSocket server is the server that listens for inbound connections
  private wsServer?: WebSocketServer;
  private config: HandlerRuntimeConfig;
  private mode: HandlerRuntimeMode = HandlerRuntimeMode.OUTBOUND;
  private port?: number;
  private serverConfig?: ServerConfig;
  /** When inbound TLS, underlying HTTPS server must be closed explicitly. */
  private inboundHttpsServer?: https.Server;

  private transactionHandlers: Map<string, TransactionHandler> = new Map();
  private eventSources: Map<string, EventSource> = new Map();
  private eventSourceConfigs: Map<string, WSEventSourceConfig> = new Map();
  private eventProcessors: Map<string, EventProcessor> = new Map();

  private reconnectResolve?: (value: void | PromiseLike<void>) => void;
  private reconnectReject?: (reason?: any) => void;
  private reconnectTimer?: NodeJS.Timeout;
  private isConnected = false;
  private shouldReconnect = true;
  // True while a connectWebSocket() backOff loop is actively (re)connecting. Used
  // so onClose does not schedule a competing reconnect timer when backOff is
  // already retrying (e.g. after an 'unexpected-response' that cleared
  // reconnectReject before the socket's 'close' event fires).
  private connecting = false;

  // Heartbeat for connection liveness detection
  private pingInterval?: NodeJS.Timeout;
  private pongTimeout?: NodeJS.Timeout;
  private readonly PING_INTERVAL_MS: number;
  private readonly PONG_TIMEOUT_MS: number;

  private engineClient: EngineClient;
  private wsProxyAdapter: WSProxyAdapter;

  /**
   * Optional handler invoked when a SETUP_TRIGGER_REQUEST arrives. Registered by
   * WorkflowEngineClient; absent during low-level direct-runtime usage (which has
   * no setup() lifecycle of its own).
   */
  private setupTriggerHandler?: (authRef: string) => Promise<{ status: 'success' | 'error'; errors?: string[] }>;

  /**
   * Per-provider capabilities declared on REGISTER_PROVIDER. Set by
   * WorkflowEngineClient just before connect(), based on inspecting the actual
   * handlers the customer registered. Direct-runtime users leave this empty —
   * the platform then treats each capability as its conservative default.
   */
  private providerCapabilities: import('../types/core').ProviderCapabilities = {};

  /**
   * Attached to every request context, so handlers can resolve service bindings
   * per request. Set by WorkflowEngineClient; absent for direct-runtime use.
   */
  private providerServices?: ProviderServices;
  /** What each handler was registered with, by the name the engine addresses it by. */
  private readonly handlerSettings = new Map<string, HandlerRegistrationSettings>();

  constructor(config: HandlerRuntimeConfig) {
    if (config.server) {
      this.mode = HandlerRuntimeMode.INBOUND;
      this.port = config.server.port;
      this.serverConfig = config.server;
    } else if (process.env.WORKFLOW_ENGINE_MODE === 'inbound') {
      this.mode = HandlerRuntimeMode.INBOUND;
      if (!process.env.WEBSOCKET_PORT) {
        throw newError(SDKErrors.MsgSDKWebSocketPortRequiredInbound);
      }
      this.port = parseInt(process.env.WEBSOCKET_PORT);
    }
    this.config = config;
    this.engineClient = new EngineClient(this);
    this.wsProxyAdapter = new WSProxyAdapter();
    this.wsProxyAdapter.setRuntime(this);
    // Set heartbeat intervals from config or use defaults
    this.PING_INTERVAL_MS = config.pingIntervalMs ?? 30000; // 30 seconds default
    this.PONG_TIMEOUT_MS = config.pongTimeoutMs ?? 10000; // 10 seconds default
  }

  /**
   * Register a transaction handler
   */
  registerTransactionHandler(name: string, handler: TransactionHandler): void {
    this.transactionHandlers.set(name, handler);
  }

  /**
   * Register an event source handler
   */
  registerEventSource(name: string, handler: EventSource): void {
    this.eventSources.set(name, handler);
  }

  /**
   * Register an event processor handler
   */
  registerEventProcessor(name: string, handler: EventProcessor): void {
    this.eventProcessors.set(name, handler);
  }

  /**
   * Register a callback invoked when the provider-proxy dispatches a setup trigger.
   * The callback runs the registered setup hooks with the supplied authRef and returns
   * the aggregated result. When no callback is registered (e.g. low-level direct-runtime
   * use), incoming SETUP_TRIGGER_REQUEST messages are acknowledged with success — this
   * keeps deploy-time triggers from failing against runtimes that have no setup hooks.
   */
  registerSetupTriggerHandler(
    handler: (authRef: string) => Promise<{ status: 'success' | 'error'; errors?: string[] }>,
  ): void {
    this.setupTriggerHandler = handler;
  }

  /**
   * Set the per-provider capabilities to declare on the next (or current) WS
   * connection. Called by WorkflowEngineClient right before connect(), after
   * all handlers are registered — the client inspects its own handler list to
   * derive each flag (`hasSetupHooks`, etc). Idempotent; overwrites previous
   * value. Reconnects re-send the latest declared value.
   */
  setProviderCapabilities(caps: import('../types/core').ProviderCapabilities): void {
    this.providerCapabilities = { ...caps };
  }

  /**
   * Set what handlers can reach through the provider, attached to every request
   * context from then on.
   */
  setProviderServices(services: ProviderServices): void {
    this.providerServices = services;
  }

  /**
   * Set the config, secrets and files a handler was registered with. A request
   * for the handler sees them in place of the provider-wide ones; each that is
   * left out falls back to the provider-wide value.
   */
  setHandlerSettings(handlerName: string, settings: HandlerRegistrationSettings): void {
    this.handlerSettings.set(handlerName, settings);
  }

  /** What a handler's requests reach through the provider. */
  private providerServicesFor(handlerName: string | undefined): ProviderServices | undefined {
    const base = this.providerServices;
    const own = handlerName === undefined ? undefined : this.handlerSettings.get(handlerName);
    if (!base || !own) {
      return base;
    }
    return {
      providerName: base.providerName,
      getServiceClientOptions: base.getServiceClientOptions,
      config: own.config !== undefined ? own.config : base.config,
      secrets: own.secrets ?? base.secrets,
      files: own.files ?? base.files,
    };
  }

  /**
   * Get the WS proxy adapter for service proxy requests in hosted mode.
   */
  getWSProxyAdapter(): WSProxyAdapter {
    return this.wsProxyAdapter;
  }

  /**
   * Get all registered handlers
   */
  getAllHandlers(): Handler[] {
    return [
      ...Array.from(this.transactionHandlers.values()),
      ...Array.from(this.eventSources.values()),
      ...Array.from(this.eventProcessors.values()),
    ];
  }

  /**
   * Initialize all handlers and connect to WebSocket
   */
  async start(): Promise<void> {
    if (this.mode === HandlerRuntimeMode.INBOUND) {
      log.info('Starting handler runtime in inbound mode', {
        port: this.port,
        provider: this.config.providerName
      });
    } else {
      log.info('Starting handler runtime in outbound mode and registering with workflow engine at', {
        url: this.config.url,
        provider: this.config.providerName
      });
    }

    // Initialize all handlers
    for (const [name, handler] of this.transactionHandlers.entries()) {
      await handler.init(this.engineClient);
      log.debug('Initialized transaction handler', { name });
    }
    for (const [name, handler] of this.eventSources.entries()) {
      await handler.init(this.engineClient);
      log.debug('Initialized event source', { name });
    }
    for (const [name, handler] of this.eventProcessors.entries()) {
      await handler.init(this.engineClient);
      log.debug('Initialized event processor', { name });
    }

    if (this.mode === HandlerRuntimeMode.INBOUND) {
      this.shouldReconnect = false;
      this.createWebSocketServer();
    } else {
      // Connect to WebSocket with retry
      await this.connectWebSocket();
    }
  }

  /**
   * Stop the runtime and close all handlers
   */
  stop(): void {
    log.info('Stopping handler runtime');

    this.shouldReconnect = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    // Clean up heartbeat
    this.cleanupHeartbeat();

    if (this.ws) {
      this.ws.close();
    }

    if (this.wsServer) {
      this.wsServer.close();
    }
    if (this.inboundHttpsServer) {
      this.inboundHttpsServer.close();
      this.inboundHttpsServer = undefined;
    }

    for (const [name, handler] of this.transactionHandlers.entries()) {
      handler.close();
      log.debug('Closed transaction handler', { name });
    }
    for (const [name, handler] of this.eventSources.entries()) {
      handler.close();
      log.debug('Closed event source', { name });
    }
    for (const [name, handler] of this.eventProcessors.entries()) {
      handler.close();
      log.debug('Closed event processor', { name });
    }
  }

  /**
   * Check if connected to the workflow engine
   */
  get isWebSocketConnected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Send a message over WebSocket
   */
  sendMessage(message: any): void {
    if (this.ws && this.isConnected) {
      this.ws.send(JSON.stringify(message));
    } else {
      log.warn('Attempted to send message while disconnected');
    }
  }

  // ============================================================================
  // WebSocket Connection Management
  // ============================================================================

  private createWebSocketServer(): void {
    const port = resolveInboundListenPort(this.port);
    const address = this.serverConfig?.address ?? '0.0.0.0';
    const tls = this.serverConfig?.tls;

    if (tls?.enabled && tls.cert && tls.key) {
      const httpsOptions: https.ServerOptions = {
        cert: tls.cert,
        key: tls.key,
      };
      if (tls.ca) {
        httpsOptions.ca = tls.ca;
      }
      const httpsServer = https.createServer(httpsOptions);
      this.inboundHttpsServer = httpsServer;
      httpsServer.listen(port, address, () => {
        log.info('WebSocket server (TLS) listening', { address, port, provider: this.config.providerName });
      });
      this.wsServer = new WebSocketServer({ server: httpsServer });
    } else {
      this.wsServer = new WebSocketServer({ port, host: address });
      log.info('WebSocket server listening', { address, port, provider: this.config.providerName });
    }

    this.wsServer.on('connection', (ws, req) => {
      log.info('WebSocket server connection', { remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort });
      this.ws = ws;
      this.isConnected = true;
      this.setupHeartbeat();
      this.registerProviderAndHandlers();
      ws.on('error', this.onError.bind(this));
      ws.on('close', this.onClose.bind(this));
      ws.on('message', this.onMessage.bind(this));
    });
  }

  private async connectWebSocket(): Promise<void> {
    this.connecting = true;
    try {
      return await backOff(
      () =>
        new Promise<void>((resolve, reject) => {
          if (!this.config.url) {
            throw newError(SDKErrors.MsgSDKURLRequiredOutbound);
          }
          log.debug('Connecting to WebSocket', { url: this.config.url });

          const wsOptions: ClientOptions = {
            ...this.config.options,
            headers: {
              ...this.config.options?.headers,
              ...this.config.headers,
            },
            handshakeTimeout: this.PING_INTERVAL_MS,
          };

          if (this.config.authToken) {
            // We can default to Authorization if not set
            const authHeaderName = this.config.authHeaderName ?? 'Authorization';
            wsOptions.headers = {
              ...wsOptions.headers,
              [authHeaderName]: this.config.authToken,
            };
          }

          this.ws = new WebSocket(this.config.url, wsOptions);
          this.reconnectResolve = resolve;
          this.reconnectReject = reject;

          this.ws.on('error', this.onError.bind(this));
          this.ws.on('open', this.onOpen.bind(this));
          this.ws.on('message', this.onMessage.bind(this));
          this.ws.on('close', this.onClose.bind(this));
          this.ws.on('unexpected-response', (_req: any, res: IncomingMessage) => {
            let responseData = '';
            res.pipe(
              new Transform({
                transform(chunk, _encoding, callback) {
                  responseData += chunk;
                  callback();
                },
                flush: () => {
                  const msg = `Connect error [${res.statusCode}]: ${responseData}`;
                  log.error('Unexpected HTTP response during WebSocket upgrade', {
                    statusCode: res.statusCode,
                    body: responseData,
                  });
                  if (this.reconnectReject) {
                    this.reconnectReject(new Error(msg));
                    this.reconnectReject = undefined;
                    this.reconnectResolve = undefined;
                  }
                },
              }),
            );
          });
        }),
      {
        ...(this.config.maxAttempts ? { numOfAttempts: this.config.maxAttempts } : {}),
        // stop() ends the loop at its next attempt
        retry: () => this.shouldReconnect,
      }
      );
    } finally {
      this.connecting = false;
    }
  }

  private onError(error: Error): void {
    log.error('WebSocket error', { error: error.message });
    if (this.reconnectReject) {
      this.reconnectReject(error);
    }
  }

  private onOpen(): void {
    this.isConnected = true;
    log.info('WebSocket connected');

    if (this.reconnectResolve) {
      this.reconnectResolve();
      this.reconnectResolve = undefined;
      this.reconnectReject = undefined;
    }

    // Setup heartbeat for connection liveness detection
    this.setupHeartbeat();

    this.registerProviderAndHandlers();
  }

  private onClose(): void {
    this.isConnected = false;
    log.info('WebSocket closed');

    // Clean up heartbeat
    this.cleanupHeartbeat();

    // Cancel in-flight service proxy requests
    this.wsProxyAdapter.cancelAll();

    if (this.reconnectReject) {
      this.reconnectReject(new Error('WebSocket closed'));
      this.reconnectReject = undefined;
      this.reconnectResolve = undefined;
    } else if (this.shouldReconnect && !this.reconnectTimer && !this.connecting) {
      // Skip when a backOff loop is already (re)connecting — otherwise an
      // 'unexpected-response' (which rejects/clears reconnectReject so backOff
      // retries) followed by a 'close' would spawn a second, competing loop.
      const delay = this.config.reconnectDelay || 1000;
      log.info('Reconnecting', { delay });
      this.scheduleReconnect(delay);
    }
  }

  /**
   * Reconnect after an established connection dropped. When a connectWebSocket()
   * loop runs out of attempts this logs the failure and tries again after a
   * capped delay, until the engine answers or stop() is called. The rejection is
   * always handled here: nothing awaits this path, so an unhandled one would end
   * the process.
   */
  private scheduleReconnect(delay: number): void {
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connectWebSocket().catch((error: unknown) => {
        if (!this.shouldReconnect) {
          return;
        }
        const retryDelay = Math.min(this.config.reconnectDelay || 1000, MAX_RECONNECT_RETRY_DELAY_MS);
        log.error('Reconnect attempts exhausted, will keep trying', {
          error: error instanceof Error ? error.message || error.name : String(error),
          retryDelay,
        });
        if (!this.reconnectTimer) {
          this.scheduleReconnect(retryDelay);
        }
      });
    }, delay);
  }

  private onMessage(data: any, isBinary: boolean): void {
    try {
      const message = isBinary ? data : data.toString();

      if (typeof message === 'string') {
        const msg = JSON.parse(message);
        this.handleMessage(msg);
      } else {
        log.warn('Received non-string message data, ignoring');
      }
    } catch (error) {
      log.error('Error processing message', { error: formatError(error) });
    }
  }

  // ============================================================================
  // Handler Registration
  // ============================================================================

  private registerProviderAndHandlers(): void {
    log.info('Registering provider and handlers', {
      provider: this.config.providerName,
      transactionHandlers: this.transactionHandlers.size,
      eventSources: this.eventSources.size,
      eventProcessors: this.eventProcessors.size
    });

    // Register provider. `capabilities` is omitted when no flags are set so
    // the message stays byte-identical to the pre-1.0 wire format for callers
    // that never declare any capability (e.g. direct-runtime users).
    const registerMsg: Record<string, unknown> = {
      messageType: WSMessageType.REGISTER_PROVIDER,
      id: this.generateId(),
      providerName: this.config.providerName,
      providerMetadata: this.config.providerMetadata,
    };
    if (Object.keys(this.providerCapabilities).length > 0) {
      registerMsg.capabilities = this.providerCapabilities;
    }
    this.sendMessage(registerMsg);

    // Register all transaction handlers
    for (const name of this.transactionHandlers.keys()) {
      this.registerHandler(name, WSHandlerType.TRANSACTION_HANDLER);
    }

    // Register all event sources
    for (const name of this.eventSources.keys()) {
      this.registerHandler(name, WSHandlerType.EVENT_SOURCE);
    }

    // Register all event processors
    for (const name of this.eventProcessors.keys()) {
      this.registerHandler(name, WSHandlerType.EVENT_PROCESSOR);
    }
  }

  private registerHandler(handlerName: string, handlerType: WSHandlerType): void {
    log.debug('Registering handler', { name: handlerName, type: handlerType });

    this.sendMessage({
      messageType: WSMessageType.REGISTER_HANDLER,
      id: this.generateId(),
      handlerType: handlerType,
      handler: handlerName,
    });
  }

  // ============================================================================
  // Message Routing
  // ============================================================================

  private handleMessage(msg: any): void {
    switch (msg.messageType) {
      case WSMessageType.HANDLE_TRANSACTIONS:
        this.handleTransactionsMessage(msg as WSHandleTransactions);
        break;
      case WSMessageType.EVENT_PROCESSOR_BATCH:
        this.handleEventProcessorBatch(msg as WSEventProcessorBatchRequest);
        break;
      case WSMessageType.EVENT_SOURCE_CONFIG:
        this.handleEventSourceConfig(msg as WSEventSourceConfig);
        break;
      case WSMessageType.EVENT_SOURCE_POLL:
        this.handleEventSourcePoll(msg);
        break;
      case WSMessageType.EVENT_SOURCE_VALIDATE_CONFIG:
        this.handleEventSourceValidateConfig(msg);
        break;
      case WSMessageType.EVENT_SOURCE_DELETE:
        this.handleEventSourceDelete(msg);
        break;
      case WSMessageType.ENGINE_API_SUBMIT_TRANSACTIONS_RESULT:
        this.engineClient.handleResponse(msg);
        break;
      case WSMessageType.SERVICE_PROXY_RESPONSE:
        this.wsProxyAdapter.handleResponse(msg as ServiceProxyResponse);
        break;
      case WSMessageType.SETUP_TRIGGER_REQUEST:
        this.handleSetupTriggerRequest(msg);
        break;
      case WSMessageType.PROTOCOL_ERROR:
        log.error('Protocol error received', { error: msg.error });
        break;
      case WSMessageType.REGISTER_PROVIDER:
      case WSMessageType.REGISTER_HANDLER:
        log.debug('Registration response', { messageType: msg.messageType });
        break;
      default:
        log.warn('Unknown message type', { messageType: msg.messageType });
    }
  }

  private async handleSetupTriggerRequest(msg: any): Promise<void> {
    const requestId = msg?.requestId;
    const authRef = msg?.authRef;
    log.info('Setup trigger request received', { requestId, authRefLen: typeof authRef === 'string' ? authRef.length : 0 });
    let status: 'success' | 'error' = 'success';
    let errors: string[] | undefined;
    if (typeof requestId !== 'string' || !requestId) {
      log.warn('Setup trigger request missing requestId; dropping');
      return;
    }
    if (this.setupTriggerHandler) {
      try {
        const res = await this.setupTriggerHandler(typeof authRef === 'string' ? authRef : '');
        status = res.status;
        errors = res.errors;
      } catch (err) {
        status = 'error';
        errors = [getErrorMessage(err)];
      }
    }
    // When no handler is registered (low-level runtime use), we still acknowledge so
    // service-manager's best-effort dispatch sees a successful response rather than a
    // timeout — there are simply no setup hooks to run.
    this.sendMessage({
      messageType: WSMessageType.SETUP_TRIGGER_RESPONSE,
      requestId,
      status,
      ...(errors && errors.length > 0 ? { errors } : {}),
    });
  }

  private async handleTransactionsMessage(batch: WSHandleTransactions): Promise<void> {
    if (!batch.handler) {
      log.error('Handler not set in transactions message');
      return;
    }

    log.debug('Handling transactions', {
      handler: batch.handler,
      batchId: batch.id,
      count: batch.transactions.length
    });

    const reqContext = this.newRequestContext(batch);
    const response: WSHandleTransactionsResult = {
      messageType: WSMessageType.HANDLE_TRANSACTIONS_RESULT,
      handler: batch.handler,
      id: batch.id,
      results: [],
    };

    try {
      const handler = this.transactionHandlers.get(batch.handler);
      if (handler) {
        await handler.transactionHandlerBatch(reqContext, response, batch);
      } else {
        response.error = `No transaction handler registered: ${batch.handler}`;
        log.error(response.error);
      }
    } catch (error) {
      log.error('Handler failed', { handler: batch.handler, error });
      response.results = batch.transactions.map(() => ({
        error: getErrorMessage(error)
      }));
    } finally {
      reqContext.cancel();
    }

    this.sendMessage(response);
  }

  private providerFor(handlerName: string | undefined): { provider?: ProviderServices } {
    const provider = this.providerServicesFor(handlerName);
    return provider ? { provider } : {};
  }

  newRequestContext(envelope: WSHandlerEnvelope): RequestContext {
    const controller = new AbortController();
    let timeoutId: NodeJS.Timeout | undefined;
    const deadline = typeof envelope?.deadline == 'string' && envelope.deadline.length > 0
      ? new Date(envelope.deadline).getTime()
      : NaN;
    if (!Number.isNaN(deadline)) {
      const startTime = Date.now();
      // setTimeout fires straight away for a delay it can't represent, so a far
      // deadline is reached in steps no longer than it allows.
      const arm = () => {
        timeoutId = setTimeout(() => {
          if (Date.now() < deadline) {
            arm();
            return;
          }
          controller.abort(`deadline exceeded after ${Date.now() - startTime}ms`);
        }, Math.min(Math.max(deadline - Date.now(), 0), MAX_TIMER_DELAY_MS));
      };
      arm();
    }
    return {
      requestId: envelope.id,
      authTokens: envelope.authTokens,
      authRef: (envelope as WSEventProcessorBatchRequest).authRef,
      signal: controller.signal,
      cancel: () => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        controller.abort();
      },
      ...this.providerFor(envelope?.handler),
    }
  }

  private async handleEventProcessorBatch(batch: WSEventProcessorBatchRequest): Promise<void> {
    log.debug('Handling event processor batch', {
      handler: batch.handler,
      batchId: batch.id,
      count: batch.events.length
    });

    const reqContext = this.newRequestContext(batch);
    const response: WSEventProcessorBatchResult = {
      messageType: WSMessageType.EVENT_PROCESSOR_BATCH_RESULT,
      id: batch.id,
      handler: batch.handler,
    };
    try {
      const eventProcessor = this.eventProcessors.get(batch.handler || '');
      if (eventProcessor) {
        await eventProcessor.eventProcessorBatch(reqContext, response, batch);
      } else {
        response.error = `No event processor registered: ${batch.handler}`;
        log.error(response.error);
      }
    } catch (error) {
      log.error('Event processor batch failed', { handler: batch.handler, error });
      response.error = getErrorMessage(error);
    } finally {
      reqContext.cancel();
    }

    this.sendMessage(response);
  }

  private async handleEventSourceConfig(config: WSEventSourceConfig): Promise<void> {
    log.debug('Event source config', {
      stream: config.streamId,
      name: config.streamName
    });

    // Store the config for later use during polling
    this.eventSourceConfigs.set(config.streamId, config);
  }

  private async handleEventSourcePoll(request: any): Promise<void> {

    const reqContext = this.newRequestContext(request);
    const response: WSListenerPollResult = {
      messageType: WSMessageType.EVENT_SOURCE_POLL_RESULT,
      id: request.id,
      handler: request.handler,
      events: [],
    };

    try {
      const eventSource = this.eventSources.get(request.handler || '');
      const config = this.eventSourceConfigs.get(request.streamId);

      if (eventSource && config) {
        await eventSource.eventSourcePoll(reqContext, config, response, request);
      } else {
        response.error = `No event source or config: ${request.handler}/${request.streamId}`;
        log.error(response.error);
      }
    } catch (error) {
      log.error('Event source poll failed', { handler: request.handler, error });
      response.error = getErrorMessage(error);
    } finally {
      reqContext.cancel();
    }

    this.sendMessage(response);
  }

  private async handleEventSourceValidateConfig(request: any): Promise<void> {
    log.debug('Event source validate config', { handler: request.handler });

    const reqContext = this.newRequestContext(request);
    const response: WSHandlerEnvelope = {
      messageType: WSMessageType.EVENT_SOURCE_VALIDATE_CONFIG_RESULT,
      id: request.id,
      handler: request.handler,
    };

    try {
      const eventSource = this.eventSources.get(request.handler || '');
      if (eventSource) {
        await eventSource.eventSourceValidateConfig(reqContext, response, request);
      } else {
        response.error = `No event source registered: ${request.handler}`;
        log.error(response.error);
      }
    } catch (error) {
      log.error('Event source validate config failed', {
        handler: request.handler,
        error
      });
      response.error = getErrorMessage(error);
    } finally {
      reqContext.cancel();
    }

    this.sendMessage(response);
  }

  private async handleEventSourceDelete(request: any): Promise<void> {
    log.debug('Event source delete', {
      handler: request.handler,
      stream: request.streamId
    });

    const reqContext = this.newRequestContext(request);
    const response: WSHandlerEnvelope = {
      messageType: WSMessageType.EVENT_SOURCE_DELETE_RESULT,
      id: request.id,
      handler: request.handler,
    };

    try {
      const eventSource = this.eventSources.get(request.handler || '');
      if (eventSource) {
        await eventSource.eventSourceDelete(reqContext, response, request);
        this.eventSourceConfigs.delete(request.streamId);
      } else {
        response.error = `No event source registered: ${request.handler}`;
        log.error(response.error);
      }
    } catch (error) {
      log.error('Event source delete failed', { handler: request.handler, error });
      response.error = getErrorMessage(error);
    } finally {
      reqContext.cancel();
    }

    this.sendMessage(response);
  }

  // ============================================================================
  // WebSocket Heartbeat (Ping/Pong)
  // ============================================================================

  /**
   * Setup WebSocket heartbeat for connection liveness detection.
   * Sends periodic pings and detects missing pongs to identify dead connections.
   */
  private setupHeartbeat(): void {
    if (!this.ws) {
      return;
    }

    log.debug('Setting up WebSocket heartbeat', {
      pingInterval: this.PING_INTERVAL_MS,
      pongTimeout: this.PONG_TIMEOUT_MS
    });

    // Send ping every PING_INTERVAL_MS
    this.pingInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isConnected) {
        this.ws.ping();

        // Expect pong within PONG_TIMEOUT_MS
        clearTimeout(this.pongTimeout);
        this.pongTimeout = setTimeout(() => {
          log.warn('Pong timeout - connection appears dead, reconnecting');
          this.ws?.terminate();
          // onClose will trigger reconnection
        }, this.PONG_TIMEOUT_MS);
      }
    }, this.PING_INTERVAL_MS);

    // Listen for pong responses
    this.ws.on('pong', () => {
      if (this.pongTimeout) {
        clearTimeout(this.pongTimeout);
        this.pongTimeout = undefined;
      }
    });

    // Respond to server pings (ws library handles this automatically, but we log it)
    this.ws.on('ping', () => {
      log.debug('Received WebSocket ping from server');
    });
  }

  /**
   * Cleanup heartbeat timers and handlers
   */
  private cleanupHeartbeat(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = undefined;
      log.debug('Cleared ping interval');
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = undefined;
      log.debug('Cleared pong timeout');
    }
  }

  // ============================================================================
  // Utilities
  // ============================================================================

  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }
}

