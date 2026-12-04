const ethers = window.ethers;

if (!ethers) {
  document.querySelector('#chain-status').textContent = 'ethers.js 加载失败，请检查网络后刷新页面';
  throw new Error('ethers.js 未加载');
}

const NETWORKS = {
  mainnet: {
    chainId: 56n,
    chainHex: '0x38',
    name: 'BNB Chain 主网',
    badge: 'BSC MAINNET',
    rpcUrl: 'https://bsc-dataseed.binance.org',
    explorerUrl: 'https://bscscan.com',
    saleAddress: '0xAB6b256557750FD3236E098889395a42935Ca517'
  }
};
const ACTIVE_NETWORK = 'mainnet';
const NETWORK = NETWORKS[ACTIVE_NETWORK];
const SALE_ADDRESS = NETWORK.saleAddress;
const PRICE_PER_SHARE = ethers.parseEther('0.05');
const MAX_SHARES_PER_USER = 2;
const SALE_CLOSED = true;
const SALE_ABI = [
  'function totalShares() view returns (uint256)',
  'function owner() view returns (address)',
  'function userShares(address) view returns (uint256)',
  'function isPaused() view returns (bool)',
  'function referrer(address) view returns (address)',
  'function directReferralCount(address) view returns (uint256)',
  'function secondLevelReferralCount(address) view returns (uint256)',
  'function directReferralVolume(address) view returns (uint256)',
  'function secondLevelReferralVolume(address) view returns (uint256)',
  'function totalReferralVolume(address) view returns (uint256)',
  'function userInviteCode(address) view returns (uint32)',
  'function hasInviteCode(address) view returns (bool)',
  'function inviteCodeOwner(uint32) view returns (address)',
  'function pendingRewards(address) view returns (uint256)',
  'function registerInviteCode(uint32)',
  'function bindReferrer(uint32)',
  'function purchase(uint256) payable',
  'function purchaseWithReferrer(uint256,uint32) payable',
  'function purchaserCount() view returns (uint256)',
  'function getPurchaseRecords(uint256,uint256) view returns (address[],uint256[],uint256[])',
  'function claimRewards()',
  'event ReferrerBound(address indexed user, address indexed referrer)'
];

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const dialog = $('#site-dialog');
const state = {
  quantity: 1,
  walletProvider: null,
  signer: null,
  contract: null,
  account: null,
  inviteCode: '',
  referrerBound: false,
  referrerAddress: ethers.ZeroAddress,
  isOwner: false,
  directInviteeCount: 0n,
  onTargetChain: true,
  paused: false,
  totalShares: 0n,
  busy: false,
  refreshPromise: null,
  manualRefreshUntil: 0
};

const PURCHASE_RECORDS_PAGE_SIZE = 10;
const READ_RPC_COOLDOWN_MS = 15_000;
const READ_RPC_NODES = [...new Set([
  'https://rpc.ankr.com/bsc/79933c434b129746bce3bab41e14839cdf840acbf4c1db40b2a3db882cc243c7',
  NETWORK.rpcUrl,
  'https://bsc-dataseed-public.bnbchain.org',
  'https://bsc-rpc.publicnode.com'
])].map(url => {
  const request = new ethers.FetchRequest(url);
  request.timeout = 12_000;
  return {
    provider: new ethers.JsonRpcProvider(request),
    cooldownUntil: 0
  };
});

function isRetryableReadRpcError(error) {
  const code = String(error?.code || '').toUpperCase();
  if (['CALL_EXCEPTION', 'BAD_DATA', 'INVALID_ARGUMENT', 'PURCHASE_RECORDS_FORBIDDEN'].includes(code)) {
    return false;
  }

  const details = [
    error?.shortMessage,
    error?.message,
    error?.info?.error?.message,
    error?.error?.message,
    error?.code
  ].filter(Boolean).join(' ').toLowerCase();
  return /timeout|timed out|network error|failed to fetch|fetch failed|server error|gateway|too many requests|rate.?limit|\b429\b|\b502\b|\b503\b|\b504\b|econnreset|econnrefused|enotfound|eai_again|socket hang up|-32005/.test(details);
}

let purchaseRecordsRequestId = 0;
let previousFocus;
let toastTimer;
let refreshCooldownTimer;

async function withReadRpcFallback(operation) {
  const now = Date.now();
  const available = READ_RPC_NODES.filter(node => node.cooldownUntil <= now);
  const nodes = available.length
    ? available
    : [...READ_RPC_NODES].sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  let blockTag;
  let lastError;

  for (const node of nodes) {
    try {
      const network = await node.provider.getNetwork();
      if (network.chainId !== NETWORK.chainId) {
        const networkError = new Error(`RPC Chain ID不匹配：${network.chainId}`);
        networkError.code = 'NETWORK_ERROR';
        throw networkError;
      }
      if (blockTag === undefined) blockTag = await node.provider.getBlockNumber();
      return await operation(node.provider, blockTag);
    } catch (error) {
      if (!isRetryableReadRpcError(error)) throw error;
      lastError = error;
      node.cooldownUntil = Date.now() + READ_RPC_COOLDOWN_MS;
    }
  }

  throw lastError || new Error('所有只读 RPC 节点暂时不可用');
}

function networkUnavailableMessage() {
  return `钱包${state.account ? '已连接' : '未连接'}，但暂时无法读取${NETWORK.name}节点；请检查网络或 VPN（如所在网络需要），然后点击“刷新数据”重试。`;
}

function toast(message) {
  $('#toast').textContent = message;
  $('#toast').classList.add('toast-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('#toast').classList.remove('toast-visible'), 4000);
}

function formatBnb(value) {
  return `${Number(ethers.formatEther(value)).toFixed(4)} BNB`;
}

function setBnbAmount(element, value) {
  const amount = Number(ethers.formatEther(value)).toFixed(4);
  element.innerHTML = `${amount} <small>BNB</small>`;
}

function transactionErrorMessage(error, label) {
  if (error?.code === 4001 || error?.code === 'ACTION_REJECTED') {
    return '你已在钱包中取消本次操作';
  }

  const details = [
    error?.shortMessage,
    error?.reason,
    error?.message,
    error?.info?.error?.message,
    error?.error?.message
  ].filter(Boolean).join(' ').toLowerCase();

  if (details.includes('not project recipient')) {
    return label === '领取项目款'
      ? '当前发起地址不是合约登记的项目方多签地址。请从多签钱包发起领取，再由3/4签名人确认。'
      : `${label}失败：当前钱包没有执行此项目方操作的权限。`;
  }
  if (details.includes('invite code not found')) {
    return '邀请码无效或已不存在，本次交易未完成；请检查邀请码后重试。';
  }
  if (details.includes('cannot refer yourself')) {
    return '不能使用自己的邀请码绑定自己，本次认购未完成。';
  }
  if (details.includes('referrer already bound')) {
    return '当前钱包已绑定邀请人，邀请关系不可更改；请刷新链上状态后重试。';
  }
  if (details.includes('binding would create a cycle')) {
    return '该邀请码会形成邀请关系循环，无法绑定；本次认购未完成。';
  }
  if (details.includes('no pending rewards')) {
    return '当前钱包暂无待领取佣金，请刷新链上余额后再试。';
  }
  if (details.includes('reward transfer failed')) {
    return '你的钱包合约拒收了 BNB，佣金领取已回滚，待领取余额仍保留。请检查收款钱包是否支持接收 BNB。';
  }
  if (details.includes('no pending project funds')) {
    return '项目方当前没有待领取款项，请刷新余额后再试。';
  }
  if (details.includes('project transfer failed')) {
    return '项目方多签未能接收 BNB，领取已回滚，待领取余额仍保留。请确认多签可接收原生 BNB。';
  }
  if (details.includes('insufficient funds')) {
    return '发起钱包的 BNB 不足以支付网络手续费。';
  }
  if (/network|timeout|timed out|server error|could not detect|missing response/.test(details)) {
    return '区块链节点暂时无响应，资金状态未确认。请稍后刷新链上数据，并先检查交易记录，避免重复提交。';
  }
  if (details.includes('execution reverted') || details.includes('call exception')) {
    return label === '领取佣金'
      ? '佣金领取被合约拒绝。请确认当前钱包有待领取佣金，且收款钱包可以接收 BNB。'
      : label === '领取项目款'
        ? '项目款领取被合约拒绝。请确认使用项目方多签地址发起，并检查待领取余额。'
        : `${label}被合约拒绝，请检查操作条件后重试。`;
  }
  return `${label}失败：${error?.shortMessage || error?.reason || error?.message || '未知错误'}`;
}

function shortAddress(address) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function isSixDigitCode(value) {
  return value.length === 6 && [...value].every(char => char >= '0' && char <= '9');
}

function setQuantity(value, report = false) {
  const number = Number(value);
  const invalid = !Number.isInteger(number) || number < 1 || number > MAX_SHARES_PER_USER;
  state.quantity = Math.min(MAX_SHARES_PER_USER, Math.max(1, Math.round(number || 1)));

  $('#quantity').value = String(state.quantity);
  $('#total').innerHTML = `${(state.quantity * 0.05).toFixed(2)} <small>BNB</small>`;
  $('#quantity').disabled = SALE_CLOSED;
  $('#decrease').disabled = SALE_CLOSED || state.quantity <= 1;
  $('#increase').disabled = SALE_CLOSED || state.quantity >= MAX_SHARES_PER_USER;
  $('.presets button').forEach(button => { button.disabled = SALE_CLOSED; });
  $('#quantity-error').hidden = !(invalid && report);
  $('#quantity-error').textContent = invalid && report
    ? '请选择 1 至 2 之间的整数份额，已为你调整。'
    : '';

  $$('.presets button').forEach(button => {
    const selected = Number(button.dataset.quantity) === state.quantity;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function renderReferrerBinding(canTransact) {
  const bound = Boolean(state.account && state.referrerBound);
  const input = $('#referrer-code');
  const button = $('#bind-referrer');

  $('#bind-row').classList.toggle('is-bound', bound);
  $('#referrer-bound-status').hidden = !bound;
  $('#bound-referrer-address').textContent = bound ? shortAddress(state.referrerAddress) : '—';
  input.disabled = !canTransact || bound;
  input.placeholder = bound ? '绑定已完成，无法修改' : '输入6位邀请码';
  if (bound) input.value = '';
  button.disabled = !canTransact || bound;
  button.textContent = bound ? '✓ 已绑定' : '确认绑定';
}

function renderWallet() {
  const connected = Boolean(state.account);
  const canTransact = connected && state.onTargetChain && !state.busy;

  $$('.wallet-label').forEach(element => {
    element.textContent = connected ? shortAddress(state.account) : '连接钱包';
  });

  $('#mint-action span').textContent = SALE_CLOSED
    ? 'IDO已结束'
    : connected ? '确认 BNB 私募认购' : '连接钱包 · 认购';
  $('#mint-action').disabled = SALE_CLOSED || state.busy;
  $('#wallet-short').textContent = connected ? shortAddress(state.account) : '未连接';
  $('#referral-label').textContent = connected
    ? state.inviteCode
      ? `${location.origin}${location.pathname}?ref=${state.inviteCode}`
      : '先登记邀请码，生成你的邀请链接'
    : '连接钱包后显示你的邀请链接';

  $('#register-code').disabled = !canTransact || Boolean(state.inviteCode);
  $('#open-purchase-records').hidden = !state.isOwner;
  if (!state.isOwner && dialog.open && $('#purchase-record-content')) closeDialog();
  renderReferrerBinding(canTransact);
  $('#claim-rewards').disabled = !canTransact;
  $('#copy-referral').disabled = !connected || !state.inviteCode;
}

async function ensureTargetNetwork() {
  if (!NETWORK.saleAddress) {
    throw new Error(`${NETWORK.name}合约尚未配置，已禁止连接和交易`);
  }

  const chainId = await window.ethereum.request({ method: 'eth_chainId' });
  if (BigInt(chainId) === NETWORK.chainId) return;

  try {
    await window.ethereum.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: NETWORK.chainHex }]
    });
  } catch (error) {
    if (error.code !== 4902) throw error;
    await window.ethereum.request({
      method: 'wallet_addEthereumChain',
      params: [{
        chainId: NETWORK.chainHex,
        chainName: NETWORK.name,
        nativeCurrency: { name: ACTIVE_NETWORK === 'mainnet' ? 'BNB' : 'tBNB', symbol: ACTIVE_NETWORK === 'mainnet' ? 'BNB' : 'tBNB', decimals: 18 },
        rpcUrls: [NETWORK.rpcUrl],
        blockExplorerUrls: [NETWORK.explorerUrl]
      }]
    });
  }
}

function renderTeamStats(stats = null) {
  const placeholder = !state.account
    ? '连接钱包后读取'
    : !state.onTargetChain ? '切换主网后读取' : '—';
  const values = stats || {
    directCount: placeholder,
    secondCount: placeholder,
    totalCount: placeholder,
    directVolume: placeholder,
    secondVolume: placeholder,
    totalVolume: placeholder
  };

  $('#team-direct-count').textContent = typeof values.directCount === 'bigint'
    ? `${values.directCount} 人` : values.directCount;
  $('#team-second-count').textContent = typeof values.secondCount === 'bigint'
    ? `${values.secondCount} 人` : values.secondCount;
  $('#team-total-count').textContent = typeof values.totalCount === 'bigint'
    ? `${values.totalCount} 人` : values.totalCount;
  [
    ['#team-direct-volume', values.directVolume],
    ['#team-second-volume', values.secondVolume],
    ['#team-total-volume', values.totalVolume]
  ].forEach(([selector, value]) => {
    if (typeof value === 'bigint') setBnbAmount($(selector), value);
    else $(selector).textContent = value;
  });
}

async function performChainRefresh() {
  if (!SALE_ADDRESS) {
    $('#chain-status').textContent = `${NETWORK.name}合约待部署，交互已锁定`;
    $('#network-badge').textContent = NETWORK.badge;
    state.onTargetChain = false;
    renderWallet();
    return;
  }

  let walletOnTargetChain = !state.account;
  if (state.account && window.ethereum) {
    try {
      const chainId = await window.ethereum.request({ method: 'eth_chainId' });
      walletOnTargetChain = BigInt(chainId) === NETWORK.chainId;
    } catch {
      walletOnTargetChain = false;
    }
  }

  const data = await withReadRpcFallback(async (readProvider, blockTag) => {
    const sale = new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider);
    const [totalShares, paused, owner] = await Promise.all([
      sale.totalShares({ blockTag }),
      sale.isPaused({ blockTag }),
      sale.owner({ blockTag })
    ]);
    if (!state.account || !walletOnTargetChain) {
      return { totalShares, paused, owner, userData: null };
    }

    const [
      userShares,
      referrer,
      hasCode,
      pendingRewards,
      directInviteeCount,
      secondLevelReferralCount,
      directReferralVolume,
      secondLevelReferralVolume,
      totalReferralVolume
    ] = await Promise.all([
      sale.userShares(state.account, { blockTag }),
      sale.referrer(state.account, { blockTag }),
      sale.hasInviteCode(state.account, { blockTag }),
      sale.pendingRewards(state.account, { blockTag }),
      sale.directReferralCount(state.account, { blockTag }),
      sale.secondLevelReferralCount(state.account, { blockTag }),
      sale.directReferralVolume(state.account, { blockTag }),
      sale.secondLevelReferralVolume(state.account, { blockTag }),
      sale.totalReferralVolume(state.account, { blockTag })
    ]);
    const inviteCode = hasCode
      ? (await sale.userInviteCode(state.account, { blockTag })).toString().padStart(6, '0')
      : '';
    return {
      totalShares,
      paused,
      owner,
      userData: {
        userShares,
        referrer,
        hasCode,
        pendingRewards,
        directInviteeCount,
        secondLevelReferralCount,
        directReferralVolume,
        secondLevelReferralVolume,
        totalReferralVolume,
        inviteCode
      }
    };
  });

  state.onTargetChain = walletOnTargetChain;
  state.isOwner = Boolean(
    state.account && walletOnTargetChain && ethers.getAddress(state.account) === ethers.getAddress(data.owner)
  );
  state.totalShares = data.totalShares;
  state.paused = data.paused;
  $('#sale-status').textContent = SALE_CLOSED
    ? 'IDO已结束'
    : data.paused ? '已暂停' : data.totalShares >= 3000n ? '已售罄' : '认购开放';
  $('#network-badge').textContent = NETWORK.badge;
  $('#chain-status').textContent = state.account && !walletOnTargetChain
    ? `钱包已连接，请在钱包中切换到${NETWORK.name}`
    : state.account
      ? `✓ 钱包已连接 · ${NETWORK.name} · ${shortAddress(SALE_ADDRESS)}`
      : `${NETWORK.name} · ${shortAddress(SALE_ADDRESS)}`;

  if (!data.userData) {
    renderTeamStats();
    renderWallet();
    return;
  }

  const {
    userShares,
    referrer,
    hasCode,
    pendingRewards,
    directInviteeCount,
    secondLevelReferralCount,
    directReferralVolume,
    secondLevelReferralVolume,
    totalReferralVolume,
    inviteCode
  } = data.userData;
  state.inviteCode = inviteCode;
  state.referrerBound = referrer !== ethers.ZeroAddress;
  state.referrerAddress = referrer;
  state.directInviteeCount = directInviteeCount;
  $('#user-shares').textContent = userShares.toString();
  $('#user-referrer').textContent = state.referrerBound ? shortAddress(referrer) : '未绑定';
  $('#my-invite-code').textContent = inviteCode || '未登记';
  setBnbAmount($('#my-pending-rewards'), pendingRewards);
  $('#register-code').hidden = hasCode;
  $('#claim-rewards').disabled = pendingRewards === 0n || state.busy;
  $('#copy-referral').disabled = !inviteCode;
  renderTeamStats({
    directCount: directInviteeCount,
    secondCount: secondLevelReferralCount,
    totalCount: directInviteeCount + secondLevelReferralCount,
    directVolume: directReferralVolume,
    secondVolume: secondLevelReferralVolume,
    totalVolume: totalReferralVolume
  });
  renderWallet();
}

function updateRefreshButton() {
  const button = $('#refresh-data');
  if (!button) return;
  const secondsLeft = Math.max(0, Math.ceil((state.manualRefreshUntil - Date.now()) / 1000));
  button.disabled = Boolean(state.refreshPromise) || secondsLeft > 0;
  button.textContent = state.refreshPromise
    ? '刷新中…'
    : secondsLeft > 0 ? `刷新（${secondsLeft}s）` : '刷新数据';
}

function refreshChainData() {
  if (state.refreshPromise) return state.refreshPromise;
  state.refreshPromise = performChainRefresh().catch(error => {
    $('#chain-status').textContent = networkUnavailableMessage();
    throw error;
  });
  updateRefreshButton();
  return state.refreshPromise.finally(() => {
    state.refreshPromise = null;
    updateRefreshButton();
  });
}

async function syncAccounts(accounts) {
  if (!accounts.length) {
    state.account = null;
    state.signer = null;
    state.contract = null;
    state.inviteCode = '';
    state.referrerBound = false;
    state.referrerAddress = ethers.ZeroAddress;
    state.isOwner = false;
    state.directInviteeCount = 0n;
    state.walletProvider = null;
    state.onTargetChain = true;

    $('#user-shares').textContent = '—';
    $('#user-referrer').textContent = '未绑定';
    $('#my-invite-code').textContent = '—';
    setBnbAmount($('#my-pending-rewards'), 0n);
    renderTeamStats();
    $('#register-code').hidden = false;

    renderWallet();
    await refreshChainData().catch(() => {});
    return;
  }

  state.walletProvider = new ethers.BrowserProvider(window.ethereum);
  state.signer = await state.walletProvider.getSigner(accounts[0]);
  state.account = ethers.getAddress(accounts[0]);
  state.isOwner = false;
  try {
    const chainId = await window.ethereum.request({ method: 'eth_chainId' });
    state.onTargetChain = BigInt(chainId) === NETWORK.chainId;
  } catch {
    state.onTargetChain = false;
  }
  renderWallet();
  state.contract = new ethers.Contract(SALE_ADDRESS, SALE_ABI, state.signer);
  try {
    await refreshChainData();
    return true;
  } catch {
    $('#chain-status').textContent = state.onTargetChain
      ? networkUnavailableMessage()
      : `钱包已连接，请在钱包中切换到${NETWORK.name}`;
    return false;
  }
}

async function connectWallet() {
  if (!window.ethereum) {
    toast('未检测到钱包，请使用 MetaMask 或 Binance Wallet');
    return;
  }

  try {
    if (!SALE_ADDRESS) throw new Error(`${NETWORK.name}合约地址尚未配置，主网功能已锁定`);
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    await ensureTargetNetwork();
    const dataLoaded = await syncAccounts(accounts);
    if (dataLoaded) {
      toast(`钱包已连接到${NETWORK.name}`);
    } else if (state.onTargetChain) {
      toast(networkUnavailableMessage());
    } else {
      toast(`钱包已连接，请在钱包中切换到${NETWORK.name}`);
    }
  } catch (error) {
    toast(error.code === 4001
      ? '你取消了钱包连接或切链'
      : `连接钱包失败：${error.shortMessage || error.message}`);
  }
}

async function runTransaction(label, action) {
  if (!state.contract || state.busy || !state.onTargetChain) return;

  state.busy = true;
  renderWallet();
  toast(`${label}：请在钱包中确认`);

  try {
    const transaction = await action();
    toast(`${label}已提交，等待${NETWORK.name}确认`);
    await transaction.wait();
    await refreshChainData();
    toast(`${label}成功，链上状态已刷新`);
  } catch (error) {
    toast(transactionErrorMessage(error, label));
  } finally {
    state.busy = false;
    renderWallet();
    await refreshChainData().catch(() => {});
  }
}

function openDialog(content) {
  previousFocus = document.activeElement;
  $('#dialog-content').innerHTML = content;
  if (!dialog.open) dialog.showModal();
  $('.dialog-close').focus();
}

function closeDialog() {
  dialog.close();
}

function renderPurchaseRecordsError(content) {
  content.innerHTML = '<p class="records-error">暂时无法读取认购数据，请检查网络后重试。</p><button class="records-retry" id="retry-purchase-records" type="button">重新加载</button>';
  $('#retry-purchase-records').addEventListener('click', () => loadPurchaseRecords(0));
}

async function loadPurchaseRecords(page) {
  const requestId = ++purchaseRecordsRequestId;
  const content = $('#purchase-record-content');
  if (!content) return;
  content.innerHTML = '<p class="records-loading">正在读取认购清单…</p>';

  try {
    const recordsPage = await withReadRpcFallback(async (readProvider, blockTag) => {
      const contract = new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider);
      await assertPurchaseRecordsOwner(contract, blockTag);
      const count = await contract.purchaserCount({ blockTag });
      const pageCount = Number((count + BigInt(PURCHASE_RECORDS_PAGE_SIZE) - 1n) / BigInt(PURCHASE_RECORDS_PAGE_SIZE));
      const safePage = pageCount === 0 ? 0 : Math.min(page, pageCount - 1);
      const [buyers, shares, amounts] = await contract.getPurchaseRecords(
        BigInt(safePage * PURCHASE_RECORDS_PAGE_SIZE),
        PURCHASE_RECORDS_PAGE_SIZE,
        { blockTag }
      );
      return { count, pageCount, safePage, buyers, shares, amounts };
    });
    const { count, pageCount, safePage, buyers, shares, amounts } = recordsPage;

    if (!dialog.open || requestId !== purchaseRecordsRequestId) return;

    const rows = buyers.map((buyer, index) =>
      `<tr><td class="records-rank">${safePage * PURCHASE_RECORDS_PAGE_SIZE + index + 1}</td><td class="records-address" title="${buyer}">${shortAddress(buyer)}</td><td class="records-shares">${shares[index].toString()} <small>份</small></td><td class="records-amount">${formatBnb(amounts[index])}</td></tr>`
    ).join('');
    content.innerHTML = `<div class="records-toolbar"><p class="records-summary">共 <b>${count.toString()}</b> 个认购地址 <span>· 按首次认购顺序</span></p><button class="records-download" id="download-purchase-records" type="button" ${count === 0n ? 'disabled' : ''}>下载表格 CSV</button></div>${rows
      ? `<div class="records-table-wrap"><table class="records-table"><thead><tr><th>#</th><th>认购地址</th><th>累计份数</th><th>累计金额</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<p class="records-empty">暂无认购记录</p>'}<div class="records-pagination"><button id="records-prev" type="button" ${safePage <= 0 ? 'disabled' : ''}>上一页</button><span>第 ${pageCount === 0 ? 0 : safePage + 1} 页 / 共 ${pageCount} 页</span><button id="records-next" type="button" ${safePage + 1 >= pageCount ? 'disabled' : ''}>下一页</button></div>`;

    $('#records-prev').addEventListener('click', () => loadPurchaseRecords(safePage - 1));
    $('#records-next').addEventListener('click', () => loadPurchaseRecords(safePage + 1));
    $('#download-purchase-records')?.addEventListener('click', event => downloadAllPurchaseRecords(event.currentTarget));
  } catch (error) {
    if (!dialog.open || requestId !== purchaseRecordsRequestId) return;
    if (error.code === 'PURCHASE_RECORDS_FORBIDDEN') {
      closeDialog();
      toast(error.message);
      return;
    }
    content.innerHTML = '<p class="records-error">主备 RPC 暂时不可用，认购数据未更新，请稍后重试。</p><button class="records-retry" id="retry-purchase-records" type="button">重新加载</button>';
    $('#retry-purchase-records').addEventListener('click', () => loadPurchaseRecords(0));
  }
}

async function assertPurchaseRecordsOwner(contract, blockTag) {
  if (!state.account || !state.onTargetChain) {
    throw Object.assign(new Error(`请连接部署者钱包并切换到${NETWORK.name}查看。`), {
      code: 'PURCHASE_RECORDS_FORBIDDEN'
    });
  }

  const owner = await contract.owner({ blockTag });
  if (ethers.getAddress(owner) !== ethers.getAddress(state.account)) {
    state.isOwner = false;
    renderWallet();
    throw Object.assign(new Error('仅此合约的部署者钱包可以查看和下载认购数据。'), {
      code: 'PURCHASE_RECORDS_FORBIDDEN'
    });
  }
}

async function downloadAllPurchaseRecords(button) {
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = '准备下载…';

  try {
    const records = await withReadRpcFallback(async (readProvider, blockTag) => {
      button.textContent = '准备下载…';
      const contract = new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider);
      await assertPurchaseRecordsOwner(contract, blockTag);
      const count = await contract.purchaserCount({ blockTag });
      if (count > 3000n) throw new Error('认购地址数量超出合约硬顶允许范围');

      const snapshotRecords = [];
      for (let offset = 0n; offset < count; offset += BigInt(PURCHASE_RECORDS_PAGE_SIZE)) {
        const [buyers, shares, amounts] = await contract.getPurchaseRecords(
          offset,
          PURCHASE_RECORDS_PAGE_SIZE,
          { blockTag }
        );
        if (buyers.length !== shares.length || buyers.length !== amounts.length) {
          throw new Error('认购数据返回长度不一致');
        }
        buyers.forEach((buyer, index) => snapshotRecords.push({
          buyer,
          shares: shares[index].toString(),
          amount: ethers.formatEther(amounts[index])
        }));
        button.textContent = `读取中 ${snapshotRecords.length}/${count.toString()}`;
      }
      return snapshotRecords;
    });
    if (records.length === 0) {
      toast('当前没有可下载的认购记录');
      return;
    }

    const escapeCsv = value => `"${String(value).replaceAll('"', '""')}"`;
    const lines = [
      ['排名', '认购地址', '累计份数', '累计金额(BNB)'].map(escapeCsv).join(','),
      ...records.map((record, index) => [
        index + 1,
        record.buyer,
        record.shares,
        record.amount
      ].map(escapeCsv).join(','))
    ];
    const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `认购数据-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已下载 ${records.length} 条认购数据`);
  } catch (error) {
    toast(`下载失败：${error.shortMessage || error.message || '请稍后重试'}`);
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

function openPurchaseRecords() {
  if (!state.isOwner) {
    toast('仅此合约的部署者钱包可以查看认购数据。');
    return;
  }
  openDialog('<p class="eyebrow">ON-CHAIN PURCHASES</p><h2 id="dialog-title">认购数据</h2><div id="purchase-record-content"></div>');
  loadPurchaseRecords(0);
}

$('#open-purchase-records').addEventListener('click', openPurchaseRecords);

$('#increase').addEventListener('click', () => setQuantity(state.quantity + 1));
$('#decrease').addEventListener('click', () => setQuantity(state.quantity - 1));
$('#quantity').addEventListener('change', event => setQuantity(event.target.value, true));
$('#quantity').addEventListener('blur', event => setQuantity(event.target.value, true));
$('#quantity').addEventListener('input', event => {
  const value = Number(event.target.value);
  if (Number.isInteger(value) && value >= 1 && value <= MAX_SHARES_PER_USER) {
    setQuantity(value);
  } else {
    $('#quantity-error').hidden = false;
    $('#quantity-error').textContent = '请输入 1 至 2 之间的整数份额。';
  }
});
$('#quantity').addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    event.target.blur();
  }
});
$$('[data-quantity]').forEach(button => {
  button.addEventListener('click', () => setQuantity(button.dataset.quantity));
});

$$('.wallet-trigger').forEach(button => button.addEventListener('click', connectWallet));

$('#refresh-data').addEventListener('click', async () => {
  if (state.refreshPromise) return;
  if (Date.now() < state.manualRefreshUntil) {
    updateRefreshButton();
    return;
  }

  state.manualRefreshUntil = Date.now() + 20_000;
  updateRefreshButton();
  clearInterval(refreshCooldownTimer);
  refreshCooldownTimer = setInterval(() => {
    updateRefreshButton();
    if (Date.now() >= state.manualRefreshUntil) clearInterval(refreshCooldownTimer);
  }, 1000);

  try {
    await refreshChainData();
    toast('链上数据已刷新');
  } catch {
    $('#chain-status').textContent = networkUnavailableMessage();
    toast(networkUnavailableMessage());
  }
});

$('#mint-action').addEventListener('click', async () => {
  if (SALE_CLOSED) return toast('IDO已结束，敬请期待上线通知。');
  if (!state.account) {
    await connectWallet();
    return;
  }
  if (!state.onTargetChain) {
    await connectWallet();
    return;
  }

  setQuantity($('#quantity').value, true);
  const shares = BigInt(state.quantity);

  try {
    const referralCode = $('#referrer-code').value.trim();
    if (!state.referrerBound && referralCode && !isSixDigitCode(referralCode)) {
      return toast('邀请码需为完整的6位数字；清空邀请码可直接认购。');
    }

    const preflight = await withReadRpcFallback(async (readProvider, blockTag) => {
      const readSale = new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider);
      const [owned, paused, total, currentReferrer] = await Promise.all([
        readSale.userShares(state.account, { blockTag }),
        readSale.isPaused({ blockTag }),
        readSale.totalShares({ blockTag }),
        readSale.referrer(state.account, { blockTag })
      ]);
      let inviter = ethers.ZeroAddress;
      if (currentReferrer === ethers.ZeroAddress && referralCode) {
        inviter = await readSale.inviteCodeOwner(Number(referralCode), { blockTag });
      }
      return { owned, paused, total, currentReferrer, inviter };
    });
    const { owned, paused, total, currentReferrer, inviter } = preflight;

    if (owned + shares > BigInt(MAX_SHARES_PER_USER)) return toast('超过此钱包的2份累计上限');
    if (paused) return toast('当前认购已暂停');
    if (total + shares > 3000n) return toast('认购份数超过剩余募集份额');

    const shouldBindReferrer = currentReferrer === ethers.ZeroAddress && referralCode.length > 0;
    const referralCodeNumber = shouldBindReferrer ? Number(referralCode) : undefined;

    if (shouldBindReferrer && inviter === ethers.ZeroAddress) {
      return toast('邀请码无效，请检查后重试；本次未发起认购。');
    }
    if (shouldBindReferrer && ethers.getAddress(inviter) === ethers.getAddress(state.account)) {
      return toast('不能使用自己的邀请码；本次未发起认购。');
    }

    const value = PRICE_PER_SHARE * shares;
    await runTransaction(
      shouldBindReferrer ? '绑定并认购' : '认购',
      () => shouldBindReferrer
        ? state.contract.purchaseWithReferrer(shares, referralCodeNumber, { value })
        : state.contract.purchase(shares, { value })
    );
  } catch (error) {
    toast(`无法提交认购：${error.shortMessage || error.reason || error.message}`);
  }
});

$('#register-code').addEventListener('click', async () => {
  if (!state.contract) return connectWallet();

  try {
    const candidate = await withReadRpcFallback(async (readProvider, blockTag) => {
      const readSale = new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider);
      for (let attempt = 0; attempt < 20; attempt++) {
        const value = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
        if (await readSale.inviteCodeOwner(value, { blockTag }) === ethers.ZeroAddress) {
          return value;
        }
      }
      return undefined;
    });
    if (candidate === undefined) throw new Error('暂时未找到可用邀请码，请重试');

    if (candidate === undefined) throw new Error('暂时未找到可用邀请码，请重试');

    await runTransaction(
      `登记邀请码 ${String(candidate).padStart(6, '0')}`,
      () => state.contract.registerInviteCode(candidate)
    );
  } catch (error) {
    toast(error.message?.includes('主备RPC暂不可用')
      ? `${error.message}；未提交登记交易。`
      : `生成邀请码失败：${error.shortMessage || error.message}`);
  }
});

$('#bind-referrer').addEventListener('click', async () => {
  if (!state.contract) return connectWallet();

  const value = $('#referrer-code').value.trim();
  if (!isSixDigitCode(value)) return toast('请输入完整的6位数字邀请码');

  await runTransaction('绑定邀请人', () => state.contract.bindReferrer(Number(value)));
});

$('#claim-rewards').addEventListener('click', async () => {
  if (!state.contract || !state.account) {
    toast('请先连接领取佣金的钱包');
    return;
  }

  try {
    const pending = await withReadRpcFallback((readProvider, blockTag) =>
      new ethers.Contract(SALE_ADDRESS, SALE_ABI, readProvider)
        .pendingRewards(state.account, { blockTag })
    );
    if (pending === 0n) {
      toast('当前钱包暂无待领取佣金，请刷新链上余额后再试。');
      return;
    }
    await runTransaction('领取佣金', () => state.contract.claimRewards());
  } catch (error) {
    toast(transactionErrorMessage(error, '领取佣金'));
  }
});

$('#copy-referral').addEventListener('click', async () => {
  if (!state.inviteCode) return;
  const url = `${location.origin}${location.pathname}?ref=${state.inviteCode}`;

  try {
    await navigator.clipboard.writeText(url);
    toast('已复制邀请链接');
  } catch {
    openDialog(`<h2 id="dialog-title">邀请链接</h2><p>请手动复制：</p><p class="demo-label">${url}</p>`);
  }
});

$('.dialog-close').addEventListener('click', closeDialog);
dialog.addEventListener('close', () => {
  dialog.classList.remove('dialog-wide', 'image-zoomed');
  previousFocus?.focus();
});
dialog.addEventListener('click', event => {
  if (event.target === dialog) closeDialog();
});

const modalContent = {
  preview: [NETWORK.badge, '网络与合约配置', `<p>当前环境：${NETWORK.name}，Chain ID ${NETWORK.chainId}。</p><p>${SALE_ADDRESS ? `当前合约：${SALE_ADDRESS}` : '主网合约尚未部署或配置，主网连接与交易保持锁定。'}</p><p>切换主网前请核对新合约地址、收款地址和已验证源码。</p>`],
  overview: ['GOAT FORTUNES', '羊礼 · 项目机制一图看懂', '<div class="overview-toolbar"><button class="overview-zoom" id="overview-zoom" type="button">⛶ 放大查看</button><a class="overview-download" href="羊礼_GOAT_FORTUNES_一图看懂项目机制_16x9-转换自-png.webp" download="羊礼_GOAT_FORTUNES_项目机制.webp">下载原图</a></div><div class="overview-image-stage"><img class="overview-image" src="羊礼_GOAT_FORTUNES_一图看懂项目机制_16x9-转换自-png.webp" alt="羊礼 GOAT FORTUNES 项目机制说明图" loading="eager"></div>'],
  mint: ['SALE PARAMETERS', '私募认购参数', '<p>每份 0.05 BNB，单地址最多 2 份，软顶 2,000 份，硬顶 3,000 份。</p>'],
  mechanism: ['IDO REFERRAL', '两代 IDO 推荐返佣', '<p>第一代为直接邀请，第二代为间接邀请。本页 IDO 返佣与生态等级订单的邀请奖励分开计算。</p><dl class="dialog-rows"><div><dt>第一代（直推）</dt><dd>5%</dd></div><div><dt>第二代（间推）</dt><dd>3%</dd></div><div><dt>单份 IDO 示例</dt><dd>0.05 BNB</dd></div><div><dt>直推返佣示例</dt><dd>0.05 × 5% = 0.0025 BNB</dd></div><div><dt>间推返佣示例</dt><dd>0.05 × 3% = 0.0015 BNB</dd></div><div><dt>未绑定邀请关系</dt><dd>对应佣金份额归项目方</dd></div><div><dt>佣金领取</dt><dd>记入待领取佣金，由用户领取至本人钱包</dd></div></dl><p class="dialog-disclaimer">邀请关系绑定后不可更改；绑定前的认购不追溯计算。页面显示待领取佣金合计，不按层级拆分。示例仅说明单份金额计算，不代表额外收益。</p>'],
  official: ['OFFICIAL DOCUMENTS', '正式白皮书待配置', '<p>请以项目方正式公布的资料和公告为准。</p>']
};

$$('[data-modal]').forEach(button => {
  button.addEventListener('click', () => {
    const [label, title, body] = modalContent[button.dataset.modal] || modalContent.preview;
    dialog.classList.toggle('dialog-wide', button.dataset.modal === 'overview');
    dialog.classList.remove('image-zoomed');
    openDialog(`<p class="eyebrow">${label}</p><h2 id="dialog-title">${title}</h2>${body}`);
    if (button.dataset.modal === 'overview') {
      $('#overview-zoom').addEventListener('click', event => {
        const zoomed = dialog.classList.toggle('image-zoomed');
        event.currentTarget.textContent = zoomed ? '收起图片' : '⛶ 放大查看';
      });
    }
  });
});

$$('[data-social]').forEach(button => {
  button.addEventListener('click', () => {
    openDialog('<h2 id="dialog-title">官方入口待配置</h2><p>请通过项目正式渠道核对链接。</p>');
  });
});

const tabs = $$('[role="tab"]');
function activateTab(tab) {
  tabs.forEach(item => {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    $(`#${item.getAttribute('aria-controls')}`).hidden = !selected;
  });
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', event => {
    let next;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next !== undefined) {
      event.preventDefault();
      activateTab(tabs[next]);
      tabs[next].focus();
    }
  });
});

$('.menu-button').addEventListener('click', () => {
  const open = $('.menu-button').getAttribute('aria-expanded') === 'true';
  $('.menu-button').setAttribute('aria-expanded', String(!open));
  $('.mobile-nav').hidden = open;
});
function setActiveNavigation(hash) {
  $$('.desktop-nav a, .mobile-nav a').forEach(link => {
    const active = link.getAttribute('href') === hash;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  });
}

$$('.desktop-nav a, .mobile-nav a').forEach(link => {
  link.addEventListener('click', () => {
    setActiveNavigation(link.getAttribute('href'));
    if (link.closest('.mobile-nav')) {
      $('.mobile-nav').hidden = true;
      $('.menu-button').setAttribute('aria-expanded', 'false');
    }
  });
});

const navigationSections = [
  ['#mint', $('#mint')],
  ['#ecosystem', $('#ecosystem')],
  ['#resources', $('#resources')],
  ['#community', $('#community')]
];
const navigationObserver = new IntersectionObserver(entries => {
  const visible = entries
    .filter(entry => entry.isIntersecting)
    .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
  if (visible) {
    const section = navigationSections.find(([, element]) => element === visible.target);
    if (section) setActiveNavigation(section[0]);
  }
}, { rootMargin: '-22% 0px -62% 0px', threshold: [0, 0.15, 0.4, 0.7] });
navigationSections.forEach(([, section]) => {
  if (section) navigationObserver.observe(section);
});
setActiveNavigation(location.hash || '#mint');

const referralCode = new URLSearchParams(location.search).get('ref');
if (isSixDigitCode(referralCode || '')) $('#referrer-code').value = referralCode;

setQuantity(1);
renderWallet();
refreshChainData().catch(() => {
  $('#chain-status').textContent = networkUnavailableMessage();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshChainData().catch(() => {});
});

if (window.ethereum) {
  window.ethereum.on('accountsChanged', accounts => {
    syncAccounts(accounts).catch(error => toast(error.message));
  });
  window.ethereum.on('chainChanged', () => window.location.reload());
  window.ethereum.request({ method: 'eth_accounts' })
    .then(syncAccounts)
    .catch(() => {});
}

setInterval(() => {
  if (!document.hidden) refreshChainData().catch(() => {});
}, 60_000);
