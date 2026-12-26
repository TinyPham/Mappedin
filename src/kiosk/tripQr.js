import {tripUrl} from './tripLink.js';

const copy = {
  vn: ['Quét mã để xem trên điện thoại', 'Mở camera và quét mã QR để tiếp tục chỉ đường.', 'Nếu bản đồ chỉ dùng trong mạng nội bộ, hãy kết nối Wi-Fi sân bay.', 'Đóng', 'Không thể mở hành trình. Vui lòng quét lại mã hoặc chọn tuyến mới.', 'Chưa có địa chỉ bản đồ cho điện thoại.', 'Vị trí kiosk'],
  en: ['Scan to continue on your phone', 'Scan this QR code with your camera to open directions.', 'For a local map, connect to airport Wi-Fi first.', 'Close', 'Could not open this trip. Scan again or choose a new route.', 'Mobile map address unavailable.', 'Kiosk location'],
  zh: ['扫码在手机上继续', '用手机相机扫描二维码以打开路线。', '内网地图需先连接机场 Wi-Fi。', '关闭', '无法打开路线。请重新扫码或选择新路线。', '手机地图地址不可用。', '自助终端位置'],
  ja: ['スマホで経路を開く', 'カメラでQRコードを読み取ってください。', '構内専用地図の場合は空港のWi-Fiに接続してください。', '閉じる', '経路を開けません。再度スキャンするか経路を選んでください。', 'モバイル地図のアドレスがありません。', '端末の位置'],
  ko: ['휴대폰에서 길찾기 계속하기', '카메라로 QR 코드를 스캔하세요.', '내부망 지도는 공항 Wi-Fi에 먼저 연결하세요.', '닫기', '경로를 열 수 없습니다. 다시 스캔하거나 새 경로를 선택하세요.', '모바일 지도 주소가 없습니다.', '키오스크 위치']
};
export const tripText = lang => copy[lang] || copy.vn;

export function clearTripQr() {
  document.getElementById('trip-qr-dialog')?.remove();
  document.getElementById('trip-qr-button')?.remove();
}

export function attachTripQr(host, origin, lang, hash) {
  if (!host || !hash) return;
  const [title, help, network, close, error, unavailable] = tripText(lang);
  const url = tripUrl(origin, lang, hash);
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'trip-qr-button';
  button.title = title;
  button.setAttribute('aria-label',title);
  button.setAttribute('aria-haspopup','dialog');
  button.innerHTML = '<svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 2h6v6H2zM12 2h6v6h-6zM2 12h6v6H2zM11 12h4v3h3M12 16v3m4-1h3m-1-7v2"/></svg>QR';
  button.onclick = async () => {
    const dialog = document.createElement('dialog');
    dialog.id = 'trip-qr-dialog';
    dialog.setAttribute('aria-labelledby','trip-qr-title');
    dialog.innerHTML = '<h2 id="trip-qr-title"></h2><p></p><canvas hidden></canvas><small></small><button type="button"></button>';
    const dismiss = dialog.querySelector('button');
    dismiss.textContent = close;
    dismiss.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.onclick = event => {
      const r = dialog.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close();
    };
    dialog.querySelector('h2').textContent = title;
    const message = dialog.querySelector('p');
    message.textContent = url ? help : unavailable;
    document.body.append(dialog);
    dialog.showModal();
    if (!url) return;
    try {
      const {default:qrcode} = await import('qrcode-generator');
      if (!dialog.isConnected) return;
      const qr = qrcode(0, 'M');
      qr.addData(url, 'Byte');
      qr.make();
      const canvas = dialog.querySelector('canvas');
      const size = qr.getModuleCount();
      canvas.width = canvas.height = (size + 8) * 8;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.fillStyle = '#102044';
      for (let row=0; row<size; row++) for (let col=0; col<size; col++) {
        if (qr.isDark(row,col)) ctx.fillRect((col+4)*8,(row+4)*8,8,8);
      }
      canvas.hidden = false;
      dialog.querySelector('small').textContent = network;
    } catch { message.textContent = error; }
  };
  host.append(button);
}
