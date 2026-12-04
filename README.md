# cc-in-chrome

Cho AI agent (Claude Code, agy, …) điều khiển **Chrome thật của bạn** (giữ nguyên đăng nhập, cookie), cùng kiến trúc với Claude in Chrome:

```
agent ──stdio (MCP)──> cc-in-chrome (Rust) ── hub WebSocket 127.0.0.1:8765
                                                 ▲ /ext            ▲ /peer
                                      Chrome extension     các phiên agent khác
                                      (chrome.debugger + chrome.scripting)
```

- Mỗi phiên agent có "tab hiện tại" riêng, nên nhiều agent chạy song song không giành tab của nhau.
- Phiên agent đầu tiên chiếm cổng và làm **hub**. Các phiên sau tự nối vào hub qua `/peer`. Nếu hub tắt, phiên kế tiếp tự lên làm hub.
- Hub chỉ nhận kết nối có Origin `chrome-extension://…` (ở `/ext`) hoặc không có Origin (process local, ở `/peer`), nên trang web không tự kết nối vào được.

## Vì sao nhanh hơn Playwright MCP

- Không khởi động trình duyệt mới mà gắn vào Chrome đang mở.
- `snapshot` được tạo ngay trong trang (mất vài ms), chỉ liệt kê phần tử tương tác kèm `ref`, không dump cả cây accessibility.
- Thao tác xong không tự snapshot lại; agent chỉ snapshot khi cần.
- `fill` điền nhiều trường trong một lần gọi.

Số liệu đo trên trang test: snapshot ~10ms, fill 3 trường ~5ms, click ~130ms, screenshot ~25–180ms.

## Cài đặt

1. Build server:
   ```sh
   cargo build --release
   ```
2. Nạp extension: mở `chrome://extensions`, bật **Developer mode**, chọn **Load unpacked** rồi trỏ tới thư mục `extension/`.
   Khi agent đang chạy, icon extension hiện badge **ON**.
3. Khai báo trong `~/.gemini/antigravity-cli/mcp_config.json`:
   ```json
   "cc-in-chrome": {
     "command": "/Users/huanpham/MyProjects/cc-in-chrome/target/release/cc-in-chrome"
   }
   ```

4. Cài skill để agent biết cách dùng tool hiệu quả:
   ```sh
   ln -s /Users/huanpham/MyProjects/cc-in-chrome/skill ~/.gemini/skills/cc-in-chrome
   ```

Sau khi sửa `extension/background.js`, bấm **Reload** extension trong `chrome://extensions`.

## Tools

| Tool | Việc |
|---|---|
| `tabs_list`, `tab_new`, `tab_select`, `tab_close` | Quản lý tab. Tab agent mở được gom vào tab group **cc-in-chrome**; các tool khác mặc định chạy trên tab hiện tại |
| `navigate` | URL, hoặc `back` / `forward` / `reload`; chờ trang load xong |
| `snapshot` | Dàn ý trang kèm ref (`mode: all` để có thêm text; `ref` để chỉ lấy một vùng như dialog, form) |
| `click` | Theo `ref` hoặc toạ độ `x,y` (CSS px, khớp với screenshot); `modifiers: "Shift"`, `"Meta"`… để giữ phím khi click |
| `hover` | Rê chuột lên `ref` hoặc `x,y` để mở menu hover, tooltip |
| `drag` | Kéo từ `ref`/`x,y` tới `toRef`/`toX,toY`: slider, danh sách sắp xếp, canvas, và kéo thả HTML5 |
| `upload_file` | Chọn file local cho ô upload (theo ref của input, label hoặc nút upload), hoặc cho hộp chọn file vừa mở; không hiện cửa sổ chọn file của hệ thống |
| `fill` | Điền input/select/checkbox, một hoặc nhiều trường (`fields`) |
| `type`, `press_key` | Gõ phím thật qua CDP (`Meta+a`, `Tab Tab Enter`…) |
| `screenshot` | Ảnh viewport; `ref` hoặc `region: [x0, y0, x1, y1]` để phóng to chụp nét một vùng |
| `batch` | Chạy nhiều tool trong một lần gọi (`actions: [{ tool, args }]`), dừng ở lỗi đầu tiên |
| `scroll`, `get_text`, `evaluate`, `console_logs`, `wait_for` | |
| `emulate` | Giả lập thiết bị như device toolbar của Chrome: viewport, DPR, mobile, touch, user agent, xoay ngang, dark mode. Có preset iPhone/Pixel/Galaxy/iPad/laptop/desktop hoặc tự đặt kích thước; `device: "off"` để tắt |
| `network_requests`, `network_request` | Danh sách request (mặc định fetch/XHR/document, lọc theo regex, type, lỗi) và chi tiết header/body của từng request. Header cookie/authorization bị ẩn trừ khi truyền `showSecrets` |

Hộp thoại `alert` / `confirm` / `prompt` được tự trả lời (accept) nên tab không bao giờ bị treo, và kết quả được báo lại trong output của thao tác đã mở nó. Truyền `dialog: "dismiss"` hoặc `promptText` cho thao tác đó để trả lời khác.

## Cấu hình

| Biến môi trường | Mặc định | |
|---|---|---|
| `CC_IN_CHROME_PORT` | `8765` | Nếu đổi thì sửa luôn `PORT` trong `extension/background.js` |
| `CC_IN_CHROME_EXTENSION_ID` | (trống) | Chỉ nhận extension có ID này |
| `CC_IN_CHROME_NEW_WINDOW` | (trống) | Đặt `1` để tab mới mặc định mở trong cửa sổ riêng của cc-in-chrome (giống truyền `newWindow: true`) |

## Hiệu ứng khi điều khiển

### Cửa sổ riêng

Mặc định, tab của agent mở ở chế độ nền ngay trong cửa sổ bạn đang dùng. Với `tab_new { newWindow: true }` (hoặc biến môi trường `CC_IN_CHROME_NEW_WINDOW=1`), tab sẽ mở trong một cửa sổ riêng tên cc-in-chrome:

- Cửa sổ được tạo mà không lấy focus, và mọi phiên agent dùng chung cửa sổ này.
- Tab của agent được active trong cửa sổ đó, nên animation vẫn chạy và chụp `screenshot` không làm màn hình của bạn chớp.
- Không nên thu nhỏ (minimize) cửa sổ này: Chrome sẽ ngừng vẽ trang và `screenshot` báo lỗi sau 8 giây.

Khi agent điều khiển một tab, viền tab đó phát sáng và có con trỏ giả di chuyển tới chỗ click, kèm hiệu ứng gợn sóng. Viền sáng tự tắt sau 8 giây không có thao tác. Overlay không lọt vào `snapshot`, `get_text` hay `screenshot`, cũng không chặn click.

- Đổi màu: sửa `COLOR` trong hàm `pageOverlay` (`extension/background.js`).
- Tắt hẳn: đặt `SHOW_OVERLAY = false`. Mỗi lần click sẽ nhanh hơn khoảng 190ms vì không phải đợi con trỏ di chuyển.

## Test

```sh
tests/run.sh
```

Lệnh này chạy 55 bài kiểm tra end-to-end (tab và group, focus, form, phân tách phiên, console, network, giả lập thiết bị, hover, kéo thả, upload file, hộp thoại, batch, chuyển giao hub) trên Chrome for Testing headless. Lần đầu nó tự tải Chrome for Testing vào `tests/.cache`. Test dùng cổng riêng (`HUB_PORT=8797`, `SITE_PORT=8811`) nên không ảnh hưởng phiên agent đang chạy.

## Giới hạn hiện tại

- Snapshot chưa đi vào iframe; shadow DOM dạng open thì có.
- Trong tab đã gắn debugger, hộp chọn file bị chặn để `upload_file` điền thay. Nếu agent `tab_select` một tab của bạn, bấm upload trong tab đó sẽ không hiện cửa sổ chọn file cho đến khi đóng tab hoặc Chrome gỡ debugger.
- Chưa có quay GIF như Claude in Chrome.
- Khi đang thao tác, Chrome hiện thanh "cc-in-chrome bridge started debugging this browser". Đây là hành vi bắt buộc của `chrome.debugger` và Claude in Chrome cũng bị.
