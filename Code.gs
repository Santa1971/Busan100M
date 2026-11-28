/**
 * Busan Galmaetgil 100M - Google Apps Script Backend (security-hardened)
 * Deploy as Web App for API access
 *
 * ── 필수 설정 (한 번만) ───────────────────────────────────────────
 * Apps Script 편집기 > 프로젝트 설정 > 스크립트 속성 에 아래 값을 추가하세요.
 *   SPREADSHEET_ID  : 대상 구글 시트 ID
 *   ADMIN_PASSWORD  : 관리자 비밀번호 (새로 만든 긴 값. 코드/깃에 절대 쓰지 말 것)
 * (HASH_SALT 는 첫 사용 시 자동 생성됩니다.)
 * ──────────────────────────────────────────────────────────────────
 */

// ============================================
// CONFIGURATION
// ============================================
const SHEETS = {
  CONFIG: 'Config',
  NOTICES: 'Notices',
  CHECKPOINTS: 'Checkpoints',
  SCHEDULE: 'Schedule',
  REGISTRATIONS: 'Registrations',
  RESULTS: 'Results',
  CARPOOL: 'Carpool',
  CHEERS: 'Cheers',
  POSTS: 'Posts'
};

const ALLOWED_STATUS = ['신청완료', '체크인완료', '취소'];

// ============================================
// SECURITY HELPERS
// ============================================
function prop(name) {
  return PropertiesService.getScriptProperties().getProperty(name);
}

function getSpreadsheetId() {
  const id = prop('SPREADSHEET_ID');
  if (!id) throw new Error('Server not configured');
  return id;
}

function sha256(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return Utilities.base64Encode(bytes);
}

function getSalt() {
  const props = PropertiesService.getScriptProperties();
  let salt = props.getProperty('HASH_SALT');
  if (!salt) {
    salt = Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('HASH_SALT', salt);
  }
  return salt;
}

// 게시글/카풀 비밀번호 해시 저장 ('h:' 접두사로 구분)
function hashPw(pw) {
  return 'h:' + sha256(getSalt() + String(pw || ''));
}

// 해시 저장분과 기존 평문 저장분 둘 다 비교 (기존 데이터 호환)
function matchPw(input, stored) {
  if (!input || stored === undefined || stored === null || stored === '') return false;
  stored = String(stored);
  if (stored.indexOf('h:') === 0) return hashPw(input) === stored;
  return stored === String(input);
}

// 시도 횟수 제한: 윈도우(초) 안에 max 회를 넘기면 예외
function throttle(key, max, seconds) {
  const cache = CacheService.getScriptCache();
  const k = 'rl_' + sha256(key).slice(0, 40);
  const n = Number(cache.get(k) || 0);
  if (n >= max) throw new Error('Too many attempts. Please try again later.');
  cache.put(k, String(n + 1), seconds);
}

// 관리자 검증: 성공 시 true, 실패 시 false (연속 실패 시 잠금)
function verifyAdmin(password) {
  const cache = CacheService.getScriptCache();
  if (Number(cache.get('admin_fail') || 0) >= 5) {
    throw new Error('Locked. Try again later.');
  }
  const stored = prop('ADMIN_PASSWORD');
  const ok = !!stored && !!password && sha256(String(password)) === sha256(stored);
  if (!ok) {
    cache.put('admin_fail', String(Number(cache.get('admin_fail') || 0) + 1), 600);
  } else {
    cache.remove('admin_fail');
  }
  return ok;
}

// ============================================
// UTILITY FUNCTIONS
// ============================================
function getSheet(name) {
  return SpreadsheetApp.openById(getSpreadsheetId()).getSheetByName(name);
}

function sheetToJSON(sheet) {
  const data = sheet.getDataRange().getValues();
  if (data.length < 2) return [];
  const headers = data[0];
  return data.slice(1).map(row => {
    const obj = {};
    headers.forEach((h, i) => obj[h] = row[i]);
    return obj;
  });
}

// 응답에서 제외할 열(비밀번호 등)을 뺀 JSON
function sheetToJSONWithout(sheet, hiddenCols) {
  return sheetToJSON(sheet).map(row => {
    const copy = Object.assign({}, row);
    hiddenCols.forEach(c => delete copy[c]);
    return copy;
  });
}

function sanitize(str) {
  if (typeof str !== 'string') return str;
  let s = str.trim().slice(0, 500);
  // 스프레드시트 수식 주입 방지
  if (/^[=@+\-\t\r]/.test(s)) s = "'" + s;
  return s.replace(/[<>\"\'&]/g, c => ({
    '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '&': '&amp;'
  }[c]));
}

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

// ============================================
// GET HANDLERS (공개 데이터만. 관리자 기능은 GET으로 제공하지 않음)
// ============================================
function doGet(e) {
  const action = e.parameter.action;

  try {
    switch (action) {
      case 'getConfig':
        return getConfig();
      case 'getNotices':
        return getNotices();
      case 'getCheckpoints':
        return getCheckpoints();
      case 'getSchedule':
        return getSchedule();
      case 'getCarpool':
        return getCarpool();
      case 'getCheers':
        return getCheers();
      case 'checkStatus':
        return checkStatus(e.parameter.name, e.parameter.phone4);
      case 'getResult':
        return getResult(e.parameter.name, e.parameter.phone4);
      case 'getPosts':
        return getPosts();
      case 'getInitialData':
        return getInitialData();
      default:
        return jsonResponse({ error: 'Invalid action' });
    }
  } catch (err) {
    return jsonResponse({ error: err.message });
  }
}

function getConfig() {
  const sheet = getSheet(SHEETS.CONFIG);
  const data = sheet.getDataRange().getValues();
  const config = {};
  data.slice(1).forEach(row => config[row[0]] = row[1]);
  return jsonResponse(config);
}

function getInitialData() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('initialData');

  if (cached) {
    return ContentService.createTextOutput(cached)
      .setMimeType(ContentService.MimeType.JSON);
  }

  const ss = SpreadsheetApp.openById(getSpreadsheetId());

  const configData = ss.getSheetByName(SHEETS.CONFIG).getDataRange().getValues();
  const config = {};
  configData.slice(1).forEach(row => config[row[0]] = row[1]);

  const notices = sheetToJSON(ss.getSheetByName(SHEETS.NOTICES));
  const schedule = sheetToJSON(ss.getSheetByName(SHEETS.SCHEDULE));
  const checkpoints = sheetToJSON(ss.getSheetByName(SHEETS.CHECKPOINTS));

  const result = {
    config: config,
    notices: notices,
    schedule: schedule,
    checkpoints: checkpoints
  };

  const jsonString = JSON.stringify(result);
  cache.put('initialData', jsonString, 300); // Cache for 5 minutes

  return ContentService.createTextOutput(jsonString)
    .setMimeType(ContentService.MimeType.JSON);
}

function getNotices() {
  return jsonResponse(sheetToJSON(getSheet(SHEETS.NOTICES)));
}

function getCheckpoints() {
  return jsonResponse(sheetToJSON(getSheet(SHEETS.CHECKPOINTS)));
}

function getSchedule() {
  return jsonResponse(sheetToJSON(getSheet(SHEETS.SCHEDULE)));
}

function getCheers() {
  const sheet = getSheet(SHEETS.CHEERS);
  const data = sheet.getDataRange().getValues();
  const cheers = data.slice(1).map(row => row[0]).filter(msg => msg && String(msg).trim());
  return jsonResponse(cheers);
}

function getCarpool() {
  // 비밀번호 열은 절대 내보내지 않고, 연락처는 마스킹
  const data = sheetToJSONWithout(getSheet(SHEETS.CARPOOL), ['password']);
  const masked = data.map(item => ({
    ...item,
    contact: item.contact ? String(item.contact).replace(/(\d{3})-?\d{4}-?(\d{4})/, '$1-****-$2') : ''
  }));
  return jsonResponse(masked);
}

// 이름 + 전화번호 뒷 4자리 필요. 시도 횟수 제한. 최소 정보만 반환.
function checkStatus(name, phone4) {
  if (!name || !phone4) {
    return jsonResponse({ error: 'Name and phone4 required' });
  }
  throttle('checkStatus:' + name, 5, 900);

  const data = sheetToJSON(getSheet(SHEETS.REGISTRATIONS));
  const match = data.find(r =>
    r.name === sanitize(name) && r.phone && String(r.phone).slice(-4) === String(phone4)
  );

  if (match) {
    return jsonResponse({
      found: true,
      status: match.status || '신청완료',
      course: match.course,
      timestamp: match.timestamp
      // birth / 전체 전화번호는 반환하지 않음
    });
  }
  return jsonResponse({ found: false });
}

// 이름 + 전화번호 뒷 4자리 필요. 시도 횟수 제한.
function getResult(name, phone4) {
  if (!name || !phone4) {
    return jsonResponse({ error: 'Name and phone4 required' });
  }
  throttle('getResult:' + name, 5, 900);

  const data = sheetToJSON(getSheet(SHEETS.RESULTS));
  const match = data.find(r =>
    r.name === name && String(r.phone_last4) === String(phone4)
  );

  if (match) {
    return jsonResponse({
      bib: match.bib,
      name: match.name,
      course: match.course,
      time: match.time,
      rank: match.rank
    });
  }
  return jsonResponse(null);
}

function getPosts() {
  // 비밀번호 열은 응답에서 제외
  const data = sheetToJSONWithout(getSheet(SHEETS.POSTS), ['password']);
  data.sort((a, b) => b.id - a.id);
  return jsonResponse(data);
}

// ============================================
// ADMIN (POST 전용, 서버에서 비밀번호 검증)
// ============================================
function getAdminData(password) {
  if (!verifyAdmin(password)) {
    return jsonResponse({ error: 'Unauthorized' });
  }
  const registrations = sheetToJSON(getSheet(SHEETS.REGISTRATIONS));
  return jsonResponse({ registrations: registrations });
}

// ============================================
// POST HANDLERS
// ============================================
function doPost(e) {
  const action = e.parameter.action;

  try {
    switch (action) {
      case 'register':
        return register(e);
      case 'submitCarpool':
        return submitCarpool(e);
      case 'deleteCarpool':
        return deleteCarpool(e);
      case 'submitPost':
        return submitPost(e);
      case 'cancelRegistration':
        return cancelRegistration(e);
      case 'updateStatus':
        return updateStatus(e);
      case 'getAdminData':
        return getAdminData(e.parameter.password);
      default:
        return jsonResponse({ error: 'Invalid action' });
    }
  } catch (err) {
    return jsonResponse({ error: err.message });
  }
}

function register(e) {
  const p = e.parameter;
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getSheet(SHEETS.REGISTRATIONS);
    const data = sheet.getDataRange().getValues();

    if (!p.name || !p.phone) {
      return jsonResponse({ success: false, error: '이름과 전화번호는 필수입니다.' });
    }
    const name = sanitize(p.name);
    const phone = sanitize(p.phone);

    // 중복 신청 확인 (저장된 값은 sanitize 된 상태이므로 같은 방식으로 비교)
    const existingRow = data.slice(1).findIndex(row =>
      String(row[1]) === name && String(row[3]) === phone && row[8] !== '취소'
    );

    if (existingRow !== -1) {
      return jsonResponse({
        success: false,
        error: '이미 신청된 정보입니다. 신청현황 조회에서 확인해주세요.',
        duplicate: true
      });
    }

    const row = [
      new Date(),
      name,
      sanitize(p.birth),
      phone,
      sanitize(p.course),
      sanitize(p.bloodType),
      sanitize(p.emergencyContact),
      sanitize(p.emergencyPhone),
      '신청완료'
    ];

    // 전화번호 등이 숫자로 자동 변환되어 앞자리 0이 사라지는 것을 막기 위해 텍스트 서식으로 기록
    const target = sheet.getRange(sheet.getLastRow() + 1, 1, 1, row.length);
    target.setNumberFormats([['yyyy-MM-dd HH:mm:ss', '@', '@', '@', '@', '@', '@', '@', '@']]);
    target.setValues([row]);
    return jsonResponse({ success: true, message: '참가 신청이 완료되었습니다.' });
  } finally {
    lock.releaseLock();
  }
}

function cancelRegistration(e) {
  const { name, phone4 } = e.parameter;
  if (!name || !phone4) {
    return jsonResponse({ success: false, error: '이름과 전화번호 뒷자리가 필요합니다.' });
  }
  throttle('cancel:' + name, 5, 900);

  const safeName = sanitize(name);
  const sheet = getSheet(SHEETS.REGISTRATIONS);
  const data = sheet.getDataRange().getValues();

  for (let i = 1; i < data.length; i++) {
    const phone = String(data[i][3] || '');
    if (data[i][1] === safeName && phone.slice(-4) === String(phone4) && data[i][8] !== '취소') {
      sheet.getRange(i + 1, 9).setValue('취소');
      return jsonResponse({ success: true, message: '신청이 취소되었습니다.' });
    }
  }

  return jsonResponse({ success: false, error: '신청 내역을 찾을 수 없습니다.' });
}

function submitCarpool(e) {
  const p = e.parameter;
  if (!p.password) {
    return jsonResponse({ success: false, error: '비밀번호가 필요합니다.' });
  }
  const sheet = getSheet(SHEETS.CARPOOL);

  const row = [
    Date.now(),
    sanitize(p.type),
    sanitize(p.origin),
    sanitize(p.contact),
    sanitize(p.seats),
    sanitize(p.time),
    hashPw(p.password) // 해시로 저장
  ];

  sheet.appendRow(row);
  return jsonResponse({ success: true });
}

function deleteCarpool(e) {
  const { id, password } = e.parameter;
  throttle('deleteCarpool:' + id, 5, 900);

  const sheet = getSheet(SHEETS.CARPOOL);
  const data = sheet.getDataRange().getValues();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][0]) === String(id) && matchPw(password, data[i][6])) {
      sheet.deleteRow(i + 1);
      return jsonResponse({ success: true });
    }
  }
  return jsonResponse({ success: false, message: '비밀번호가 일치하지 않습니다.' });
}

function submitPost(e) {
  const p = e.parameter;
  if (!p.password) {
    return jsonResponse({ success: false, error: '비밀번호가 필요합니다.' });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = getSheet(SHEETS.POSTS);
    const data = sheet.getDataRange().getValues();
    const nextId = data.length > 1 ? Math.max(...data.slice(1).map(r => r[0] || 0)) + 1 : 1;

    const row = [
      nextId,
      sanitize(p.nickname),
      sanitize(p.title),
      sanitize(p.content),
      hashPw(p.password), // 해시로 저장
      new Date().toISOString().split('T')[0],
      0 // views
    ];

    sheet.appendRow(row);
    return jsonResponse({ success: true, message: '글이 등록되었습니다.' });
  } finally {
    lock.releaseLock();
  }
}

// 관리자 전용: 비밀번호 검증 후에만 상태 변경
function updateStatus(e) {
  const { name, phone, status, password } = e.parameter;
  if (!verifyAdmin(password)) {
    return jsonResponse({ success: false, error: 'Unauthorized' });
  }
  if (ALLOWED_STATUS.indexOf(status) === -1) {
    return jsonResponse({ success: false, error: 'Invalid status' });
  }

  const sheet = getSheet(SHEETS.REGISTRATIONS);
  const data = sheet.getDataRange().getValues();

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][1]) === String(name) && String(data[i][3]) === String(phone)) {
      if (data[i][8] === '취소' && status === '체크인완료') {
        return jsonResponse({ success: false, error: '취소된 신청은 체크인할 수 없습니다.' });
      }
      sheet.getRange(i + 1, 9).setValue(status);
      return jsonResponse({ success: true });
    }
  }
  return jsonResponse({ success: false, error: 'Not found' });
}

// ============================================
// SETUP FUNCTION - Run once to create sheets
// ============================================
function setupSpreadsheet() {
  const ss = SpreadsheetApp.openById(getSpreadsheetId());

  const sheetsConfig = {
    'Config': ['Key', 'Value'],
    'Notices': ['id', 'date', 'title', 'content', 'image_url'],
    'Checkpoints': ['id', 'name', 'km', 'cutoff', 'lat', 'lon'],
    'Schedule': ['id', 'time', 'title', 'location', 'icon'],
    'Registrations': ['timestamp', 'name', 'birth', 'phone', 'course', 'bloodType', 'emergencyContact', 'emergencyPhone', 'status'],
    'Results': ['bib', 'name', 'phone_last4', 'course', 'time', 'rank'],
    'Carpool': ['id', 'type', 'origin', 'contact', 'seats', 'time', 'password'],
    'Cheers': ['message', 'name', 'timestamp'],
    'Posts': ['id', 'nickname', 'title', 'content', 'password', 'date', 'views']
  };

  for (const [name, headers] of Object.entries(sheetsConfig)) {
    let sheet = ss.getSheetByName(name);
    if (!sheet) {
      sheet = ss.insertSheet(name);
    }
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }

  Logger.log('Setup complete!');
}
