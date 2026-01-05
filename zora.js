/**
 * zora.js - Base 链监控 Zora Creator Coin 创建事件 CoinCreatedV4（不用 ABI/tuple 解析）
 *
 * 依赖：
 *   npm i ethers dotenv
 *
 * .env:
 *   WS_URL=wss://YOUR_PAID_BASE_WS
 *   RPC_URL=https://YOUR_PAID_BASE_RPC
 *   FACTORY_ADDRESS=0xYourFactoryProxyAddress
 *   START_BLOCK=0
 *   ENABLE_ERC20_ENRICH=1
 *
 * 运行：
 *   node zora.js
 *
 * 如果你遇到 “Cannot use import statement outside a module”：
 *   1) package.json 加: { "type": "module" }
 *   或 2) 把文件名改成 zora.mjs
 */

import "dotenv/config";
import { ethers } from "ethers";

// ====== 你的事件 topic0（你刚发的） ======
const TOPIC0 = "0x74b670d628e152daa36ca95dda7cb0002d6ea7a37b55afe4593db7abd1515781";

// ====== 配置 ======
const WS_URL = process.env.WS_URL || "";
const RPC_URL = process.env.RPC_URL || "";
const FACTORY_ADDRESS = (process.env.FACTORY_ADDRESS || "").toLowerCase();
const START_BLOCK = Number(process.env.START_BLOCK || 0);
const ENABLE_ERC20_ENRICH = (process.env.ENABLE_ERC20_ENRICH || "1") !== "0";

const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
];

// ====== 日志 ======
const now = () => {
  const d = new Date();
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${h}:${m}:${s}:${ms}`;
};
const info = (...a) => console.log(`[${now()}]`, ...a);
const warn = (...a) => console.warn(`[${now()}]`, ...a);
const err = (...a) => console.error(`[${now()}]`, ...a);

if (!WS_URL || !RPC_URL || !FACTORY_ADDRESS) {
  err("Missing env: WS_URL / RPC_URL / FACTORY_ADDRESS");
  process.exit(1);
}

function safeStringify(obj) {
    return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  }
  

// ====== Providers ======
const rpc = new ethers.JsonRpcProvider(RPC_URL);

// ====== 去重 ======
const seen = new Set(); // txHash:logIndex
function dedupeKey(l) {
  const idx = l.index ?? l.logIndex ?? 0;
  return `${l.transactionHash}:${idx}`;
}

// ====== 优化后的解析函数 ======
// 一次性解析所有数据，避免重复创建 Buffer
function parseEventData(l) {
  // 预处理：去掉 0x 前缀，只做一次
  const dataHex = l.data.startsWith("0x") ? l.data.slice(2) : l.data;
  const dataBuf = Buffer.from(dataHex, "hex");
  
  // 从 topics 提取地址（topics 是 32 字节 hex 字符串，地址在最后 20 字节）
  const extractAddress = (topic) => {
    if (!topic) return null;
    // topic 可能是 "0x..." 格式，去掉 0x 后取最后 40 个字符（20 字节 = 40 hex 字符）
    const hex = topic.startsWith("0x") ? topic.slice(2) : topic;
    if (hex.length < 40) return null;
    return ("0x" + hex.slice(-40)).toLowerCase();
  };
  
  const caller = extractAddress(l.topics?.[1]);
  const payoutRecipient = extractAddress(l.topics?.[2]);
  const platformReferrer = extractAddress(l.topics?.[3]);
  
  // 从 data 提取固定位置的 word（直接使用 Buffer，避免字符串操作）
  const getWord = (idx) => {
    const start = idx * 32;
    if (start + 32 > dataBuf.length) return null;
    return dataBuf.subarray(start, start + 32);
  };
  
  // 提取地址（word 的最后 20 字节）
  const getAddress = (idx) => {
    const word = getWord(idx);
    if (!word) return null;
    return ("0x" + word.toString("hex").slice(-40)).toLowerCase();
  };
  
  // 提取 BigInt（word 转 BigInt）
  const getBigInt = (idx) => {
    const word = getWord(idx);
    if (!word) return 0n;
    // 直接读取，避免字符串转换
    let result = 0n;
    for (let i = 0; i < 32; i++) {
      result = (result << 8n) | BigInt(word[i]);
    }
    return result;
  };
  
  // 解码字符串（优化：直接使用 Buffer，避免重复创建）
  const readString = (offsetBigInt) => {
    const offset = Number(offsetBigInt);
    if (!Number.isFinite(offset) || offset < 0 || offset + 32 > dataBuf.length) return null;
    
    // 读取长度（从 offset + 24 位置读取最后 8 字节）
    const len = Number(dataBuf.readBigUInt64BE(offset + 24));
    if (len < 0 || offset + 32 + len > dataBuf.length) return null;
    
    const bytes = dataBuf.subarray(offset + 32, offset + 32 + len);
    try {
      return bytes.toString("utf8");
    } catch {
      return null;
    }
  };
  
  // 提取所有数据
  const currency = getAddress(0);
  const uriOff = getBigInt(1);
  const nameOff = getBigInt(2);
  const symbolOff = getBigInt(3);
  const coin = getAddress(4);
  
  const uri = readString(uriOff);
  const nameFromEvent = readString(nameOff);
  const symbolFromEvent = readString(symbolOff);
  
  return {
    caller,
    payoutRecipient,
    platformReferrer,
    currency,
    coin,
    uri,
    nameFromEvent,
    symbolFromEvent
  };
}

// ====== 可选：RPC 补全 ERC20 信息 ======
async function enrichErc20(tokenAddr) {
  if (!ENABLE_ERC20_ENRICH) return { name: null, symbol: null, decimals: null, totalSupply: null };
  try {
    const c = new ethers.Contract(tokenAddr, ERC20_ABI, rpc);
    
    // 使用 JSON-RPC 批量请求：将 4 个调用合并为 1 个 HTTP 请求
    const nameData = c.interface.encodeFunctionData("name()");
    const symbolData = c.interface.encodeFunctionData("symbol()");
    const decimalsData = c.interface.encodeFunctionData("decimals()");
    const totalSupplyData = c.interface.encodeFunctionData("totalSupply()");
    
    // 构建 JSON-RPC 批量请求
    const batch = [
      { jsonrpc: "2.0", method: "eth_call", params: [{ to: tokenAddr, data: nameData }, "latest"], id: 1 },
      { jsonrpc: "2.0", method: "eth_call", params: [{ to: tokenAddr, data: symbolData }, "latest"], id: 2 },
      { jsonrpc: "2.0", method: "eth_call", params: [{ to: tokenAddr, data: decimalsData }, "latest"], id: 3 },
      { jsonrpc: "2.0", method: "eth_call", params: [{ to: tokenAddr, data: totalSupplyData }, "latest"], id: 4 },
    ];
    
    // 发送批量请求
    const response = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batch),
    });
    
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    
    const results = await response.json();
    
    // 解析结果（按 id 排序确保顺序正确）
    const sortedResults = results.sort((a, b) => a.id - b.id);
    
    const name = sortedResults[0]?.result ? c.interface.decodeFunctionResult("name()", sortedResults[0].result)[0] : null;
    const symbol = sortedResults[1]?.result ? c.interface.decodeFunctionResult("symbol()", sortedResults[1].result)[0] : null;
    const decimals = sortedResults[2]?.result ? c.interface.decodeFunctionResult("decimals()", sortedResults[2].result)[0] : null;
    const totalSupply = sortedResults[3]?.result ? c.interface.decodeFunctionResult("totalSupply()", sortedResults[3].result)[0] : null;
    
    return {
      name,
      symbol,
      decimals,
      totalSupply: totalSupply?.toString?.() ?? null,
    };
  } catch {
    // 如果批量请求失败，回退到原来的并行方式
    try {
      const c = new ethers.Contract(tokenAddr, ERC20_ABI, rpc);
      const [name, symbol, decimals, totalSupply] = await Promise.all([
        c.name().catch(() => null),
        c.symbol().catch(() => null),
        c.decimals().catch(() => null),
        c.totalSupply().catch(() => null),
      ]);
      return {
        name,
        symbol,
        decimals,
        totalSupply: totalSupply?.toString?.() ?? null,
      };
    } catch {
      return { name: null, symbol: null, decimals: null, totalSupply: null };
    }
  }
}

async function getBlockTimeISO(blockNumber) {
  try {
    const b = await rpc.getBlock(blockNumber);
    if (!b?.timestamp) return null;
    return new Date(Number(b.timestamp) * 1000).toISOString();
  } catch {
    return null;
  }
}

// ====== 查询创建者信息（实时查询） ======
async function fetchCreatorInfo(creatorAddress) {
  if (!creatorAddress) return null;
  
  try {
    const profileId = creatorAddress;
    
    // 设置超时：3 秒
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    
    const response = await fetch('https://api.zora.co/universal/graphql', {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Origin': 'https://zora.co',
        'Referer': 'https://zora.co/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      },
      body: JSON.stringify({
        hash: "70139e5df4ed3d7e3601558cd21e5314",
        operationName: "UserProfileWebQuery",
        variables: {
          profileId: profileId
        }
      }),
      signal: controller.signal
    });
    
    clearTimeout(timeoutId);

    if (response.status === 200) {
      const data = await response.json();
      const profile = data?.data?.profile;

      if (profile?.socialAccounts?.twitter) {
        const twitter = profile.socialAccounts.twitter;
        return {
          username: twitter.username,
          followers: twitter.followerCount,
        };
      } else {
        return null;
      }
    } else {
      return null;
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      warn(`查询创建者信息超时: ${creatorAddress}`);
    } else {
      warn(`查询创建者信息异常: ${error.message}`);
    }
    return null;
  }
}

/**
 * 解析 CoinCreatedV4（不需要 tuple poolKey 结构）
 *
 * 非 indexed 参数顺序（从你给的定义推断）：
 * 0 currency (address)               -> word0
 * 1 uri (string, offset)             -> word1
 * 2 name (string, offset)            -> word2
 * 3 symbol (string, offset)          -> word3
 * 4 coin (address)                   -> word4   ✅ CA 在这里
 * 后面还有 tuple poolKey / poolKeyHash / version（我们不依赖它们）
 */
async function handleLog(l) {
  try {
    info("收到链上消息CoinCreatedV4");
    
    const key = dedupeKey(l);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);

    // 一次性解析所有事件数据（优化：只创建一次 Buffer）
    let parsedData;
    try {
      parsedData = parseEventData(l);
    } catch (parseError) {
      err("解析事件数据失败:", parseError);
      err("事件数据:", l.data?.substring(0, 100));
      return;
    }
    
    const {
      caller,
      payoutRecipient,
      platformReferrer,
      currency,
      coin,
      uri,
      nameFromEvent,
      symbolFromEvent
    } = parsedData;

    info(`ca: ${coin}`);
    info(`uri: ${parsedData.uri}`);
    info(`nameFromEvent: ${parsedData.nameFromEvent}`);
    info(`symbolFromEvent: ${parsedData.symbolFromEvent}`);
    info(`creator: ${caller}`);
    info(`payoutRecipient: ${payoutRecipient}`);
    
    const payload = {
      chain: "base",
      factory: FACTORY_ADDRESS,
      eventTopic0: TOPIC0,
      txHash: l.transactionHash,
      blockNumber: l.blockNumber,

      // 关键
      creator: caller,
      creatorInfo: null,
      coin, // CA
      name: nameFromEvent,
      symbol: symbolFromEvent,
      uri,

      // 额外
      payoutRecipient,
      platformReferrer,
      currency,
    };

    // 筛选
    if (!shouldHandle(payload)) {
      info(`不满足筛选条件，跳过 | CA: ${coin || '未知'} | creator: ${caller || '未知'} | payoutRecipient: ${payoutRecipient || '未知'}`);
      return;
    }
    
    // 等待创建者信息查询完成
    let creatorInfo = null;
    if (caller) {
      try {
        creatorInfo = await fetchCreatorInfo(caller);
      } catch (e) {
        creatorInfo = null;
      }
    }
    
    // 如果没有 Twitter 账户，不输出监控信息
    if (!creatorInfo) {
      info(`创建者没有 Twitter 账户，不满足打印要求 | CA: ${coin || '未知'}`);
      return;
    }
    
    // 更新 payload 中的创建者信息
    payload.creatorInfo = creatorInfo;
    
    // 输出最终结果
    const formattedPayload = Object.entries(payload).map(([key, value]) => {
      try {
        let strValue = value;
        if (value === null || value === undefined) {
          strValue = 'null';
        } else if (typeof value === 'object') {
          strValue = JSON.stringify(value);
        } else {
          strValue = String(value);
        }
        return `${key}: ${strValue}`;
      } catch (e) {
        return `${key}: [无法转换]`;
      }
    }).join("\n");
    
    info(`CoinCreatedV4: @${creatorInfo.username} (${creatorInfo.followers} followers)`);
    info(formattedPayload);
    info("--------------------------------");
  } catch (error) {
    err("handleLog 处理失败:", error);
    err("错误堆栈:", error.stack);
  }
}

// ====== WS 自动重连 ======
let wsProvider = null;
let reconnectTimer = null;
let backoffMs = 500;

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const wait = Math.min(backoffMs, 15000);
  warn(`WS reconnect scheduled in ${wait}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    backoffMs = Math.min(backoffMs * 2, 15000);
    start().catch((e) => err("start failed:", String(e)));
  }, wait);
}

async function backfillIfNeeded() {
  if (!START_BLOCK || START_BLOCK <= 0) return;
  try {
    info(`Backfilling from block ${START_BLOCK} ...`);

    const logs = await rpc.getLogs({
      fromBlock: START_BLOCK,
      toBlock: "latest",
      address: FACTORY_ADDRESS,
      topics: [TOPIC0],
    });

    for (const l of logs) {
      try {
        await handleLog(l);
      } catch (error) {
        err("处理历史日志失败:", error);
        // 继续处理下一个
      }
    }
    info(`Backfill done. logs=${logs.length}`);
  } catch (error) {
    err("Backfill 失败:", error);
    // 不阻止程序继续运行
  }
}

async function start() {
  clearReconnect();

  try { wsProvider?.removeAllListeners?.(); } catch {}
  try { wsProvider?.destroy?.(); } catch {}
  wsProvider = null;

  wsProvider = new ethers.WebSocketProvider(WS_URL);
  
  // 等待 WebSocket 连接就绪（优化：先等待一小段时间让连接建立）
  let connected = false;
  
  // 先等待 200ms，让 WebSocket 有机会建立连接
  await new Promise(resolve => setTimeout(resolve, 200));
  
  // 然后检查连接状态（最多等待 3 秒）
  for (let i = 0; i < 30; i++) {
    try {
      // 优先通过实际 RPC 调用验证连接（更可靠）
      try {
        await wsProvider.getBlockNumber();
        connected = true;
        if (i > 0) {
          info(`WebSocket 连接成功 (尝试 ${i + 1}/30)`);
        } else {
          info("WebSocket 连接成功");
        }
        break;
      } catch (e) {
        // RPC 调用失败，继续等待
      }
      
      // 备用：检查 readyState
      const raw = wsProvider._websocket || wsProvider.websocket;
      if (raw && raw.readyState === 1) {
        connected = true;
        if (i > 0) {
          info(`WebSocket 连接成功 (尝试 ${i + 1}/30)`);
        } else {
          info("WebSocket 连接成功");
        }
        break;
      }
    } catch (e) {
      // 忽略
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  // 尽力监听 close/error，确保断开时自动重连
  try {
    const raw = wsProvider._websocket || wsProvider.websocket;
    if (raw) {
      raw.on("close", (code, reason) => { 
        warn(`WebSocket 连接关闭: code=${code}, reason=${reason || '无'}`);
        warn("准备自动重连...");
        scheduleReconnect(); 
      });
      raw.on("error", (e) => { 
        err(`WebSocket 错误: ${e.message || String(e)}`);
        warn("准备自动重连...");
        scheduleReconnect(); 
      });
      info("WebSocket 错误/关闭监听器已设置");
    } else {
      warn("无法访问 WebSocket 对象，无法设置错误监听器");
    }
  } catch (e) {
    warn("设置 WebSocket 监听器失败:", e.message);
  }

  await backfillIfNeeded();

  // 如果还没连接，再尝试一次验证
  if (!connected) {
    warn("WebSocket 连接检测未通过，尝试验证连接...");
    try {
      // 通过实际调用来验证连接
      await wsProvider.getBlockNumber();
      connected = true;
      info("WebSocket 连接验证成功");
    } catch (e) {
      warn("WebSocket 连接验证失败:", e.message);
      // 再等待一下，可能连接还在建立中
      for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 200));
        try {
          await wsProvider.getBlockNumber();
          connected = true;
          info("WebSocket 连接验证成功（重试后）");
          break;
        } catch (e2) {
          // 继续等待
        }
      }
    }
  }

  if (!connected) {
    err("WebSocket 连接失败，无法注册事件监听器");
    err("请检查 WS_URL 是否正确，以及网络连接是否正常");
    scheduleReconnect();
    return;
  }

  const filter = { address: FACTORY_ADDRESS, topics: [TOPIC0] };
  info(`注册事件监听器: address=${FACTORY_ADDRESS}, topic0=${TOPIC0}`);
  
  try {
    // 在 ethers.js v6 中，直接使用 filter 作为第一个参数
    wsProvider.on(filter, (l) => {
      info("🔔 收到事件，准备处理...");
      handleLog(l).catch((e) => {
        err("handleLog failed:", e);
        err("错误详情:", e.message);
        err("错误堆栈:", e.stack);
        // 不阻止程序继续运行
      });
    });
    info("✅ 事件监听器注册成功，等待新事件...");
  } catch (e) {
    err("注册事件监听器失败:", e);
    err("错误堆栈:", e.stack);
    scheduleReconnect();
    return;
  }

  backoffMs = 500;
  info("✅ WebSocket 已连接，开始监控");
  
  // 确保程序不会退出：添加定期心跳检测
  let heartbeatCount = 0;
  const heartbeatInterval = setInterval(async () => {
    heartbeatCount++;
    const timestamp = now();
    
    if (!wsProvider) {
      warn(`[心跳 #${heartbeatCount}] WebSocket provider 丢失，尝试重连...`);
      scheduleReconnect();
      return;
    }
    
    // 检查 WebSocket 连接状态
    let isConnected = false;
    try {
      const raw = wsProvider._websocket || wsProvider.websocket;
      if (raw) {
        if (raw.readyState === 1) { // 1 = OPEN
          isConnected = true;
        } else {
          warn(`[心跳 #${heartbeatCount}] WebSocket 状态异常: ${raw.readyState} (0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED)，尝试重连...`);
          scheduleReconnect();
          return;
        }
      } else {
        warn(`[心跳 #${heartbeatCount}] WebSocket 对象不存在，尝试重连...`);
        scheduleReconnect();
        return;
      }
    } catch (e) {
      warn(`[心跳 #${heartbeatCount}] 检查 WebSocket 状态失败: ${e.message}，尝试重连...`);
      scheduleReconnect();
      return;
    }
    
    // 通过实际 RPC 调用验证连接
    if (isConnected) {
      try {
        const blockNumber = await wsProvider.getBlockNumber();
        info(`[心跳 #${heartbeatCount}] ✅ WebSocket 连接正常，当前区块: ${blockNumber}`);
      } catch (e) {
        warn(`[心跳 #${heartbeatCount}] ❌ WebSocket RPC 调用失败: ${e.message}，尝试重连...`);
        scheduleReconnect();
        return;
      }
    }
  }, 30000); // 每 30 秒检查一次
  
  // 保存 interval ID，以便清理
  if (global.heartbeatInterval) {
    clearInterval(global.heartbeatInterval);
  }
  global.heartbeatInterval = heartbeatInterval;
  
  // 处理进程退出信号
  process.on('SIGINT', () => {
    info("收到退出信号，正在清理...");
    if (global.heartbeatInterval) {
      clearInterval(global.heartbeatInterval);
    }
    try { wsProvider?.destroy?.(); } catch {}
    process.exit(0);
  });
  
  process.on('SIGTERM', () => {
    info("收到终止信号，正在清理...");
    if (global.heartbeatInterval) {
      clearInterval(global.heartbeatInterval);
    }
    try { wsProvider?.destroy?.(); } catch {}
    process.exit(0);
  });
}

function shouldHandle(p) {
    try {
      // 1️⃣ 钱必须给创建者本人（最重要）
      if (p.creator !== p.payoutRecipient) return false;
    
      // 3️⃣ 作品型 name
      if (p.name && typeof p.name === 'string' && p.name.length > 40) return false;
    
      // 4️⃣ 内容型 symbol
      if (p.symbol && typeof p.symbol === 'string' && /frame|post|zora/i.test(p.symbol)) return false;
    
      return true; // 只剩 Creator Coin
    } catch (error) {
      err("shouldHandle 筛选失败:", error);
      return true; // 出错时不过滤，避免丢失数据
    }
  }
  

start().catch((e) => {
  err("Fatal:", String(e));
  process.exit(1);
});
