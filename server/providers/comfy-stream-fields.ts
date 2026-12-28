// FFprobe's codec descriptions and profiles can contain spaces, slashes and
// parentheses. Recognize complete labels rather than arbitrary diagnostic text.
const codecDescriptions = new Set([
  'H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10', 'H.265 / HEVC (High Efficiency Video Coding)',
  'H.266 / VVC (Versatile Video Coding)', 'MPEG-4 part 2', 'MPEG-1 video', 'MPEG-2 video',
  'Alliance for Open Media AV1', 'On2 VP8', 'Google VP9', 'Apple ProRes (iCodec Pro)', 'VC3/DNxHD',
  'Motion JPEG', 'FFmpeg video codec #1', 'raw video', 'Theora', 'WebP', 'CompuServe GIF (Graphics Interchange Format)',
  'AAC (Advanced Audio Coding)', 'Opus (Opus Interactive Audio Codec)', 'Vorbis', 'MP3 (MPEG audio layer 3)',
  'ALAC (Apple Lossless Audio Codec)', 'FLAC (Free Lossless Audio Codec)', 'ATSC A/52A (AC-3)', 'ATSC A/52B (AC-3, E-AC-3)',
]);

const colorSpaces = new Set([
  'unknown', 'gbr', 'rgb', 'bt709', 'fcc', 'bt470bg', 'smpte170m', 'smpte240m', 'ycgco',
  'bt2020nc', 'bt2020c', 'smpte2085', 'chroma-derived-nc', 'chroma-derived-c', 'ictcp',
]);
const colorTransfers = new Set([
  'unknown', 'bt709', 'gamma22', 'gamma28', 'smpte170m', 'smpte240m', 'linear', 'log100', 'log316',
  'iec61966-2-4', 'bt1361e', 'iec61966-2-1', 'bt2020-10', 'bt2020-12', 'smpte2084', 'smpte428', 'arib-std-b67',
]);
const colorPrimaries = new Set([
  'unknown', 'bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'film', 'bt2020',
  'smpte428', 'smpte431', 'smpte432', 'jedec-p22', 'ebu3213',
]);

export function isStreamField(name: string, value: string) {
  switch (name) {
    case 'codec_long_name':
      return codecDescriptions.has(value) || /^PCM (?:un)?signed (?:8|16|24|32|64)-bit (?:little|big)-endian$/.test(value);
    case 'profile':
      return /^(?:Constrained Baseline|Baseline|Main(?: 10| Still Picture)?|Extended|High(?: 10| 4:2:2| 4:4:4(?: Predictive)?)?(?: Intra)?)$/.test(value)
        || /^(?:Simple Profile|Advanced Simple Profile|Profile [0-3]|Professional|LC|HE-AAC(?:v2)?|Proxy|LT|Standard|HQ|4444(?: XQ)?|unknown)$/.test(value);
    case 'codec_type': return /^(?:video|audio|subtitle|data|attachment|unknown)$/.test(value);
    case 'codec_tag_string':
      // Non-printable FourCC bytes are written as decimal values in brackets.
      return /^(?:[\w. -]|\[(?:\d{1,2}|1\d\d|2[0-4]\d|25[0-5])\]){4}$/.test(value);
    case 'codec_tag': return /^0x[\da-f]{4,8}$/i.test(value);
    case 'color_range': return /^(?:unknown|tv|pc)$/.test(value);
    case 'color_space': return colorSpaces.has(value);
    case 'color_transfer': return colorTransfers.has(value);
    case 'color_primaries': return colorPrimaries.has(value);
    case 'chroma_location': return /^(?:left|center|topleft|top|bottomleft|bottom|unspecified)$/.test(value);
    case 'field_order': return /^(?:progressive|tt|bb|tb|bt|unknown)$/.test(value);
    case 'id': return value === 'N/A' || /^0x[\da-f]{1,8}$/i.test(value);
    // The default writer uses N/A when stream timing or counts are unavailable.
    case 'start_pts': case 'start_time': case 'duration_ts': case 'duration':
    case 'bit_rate': case 'max_bit_rate': case 'bits_per_raw_sample':
    case 'nb_frames': case 'nb_read_frames': case 'nb_read_packets':
      return value === 'N/A';
    case 'time_base': return /^[1-9]\d*\/[1-9]\d*$/.test(value);
    default: return false;
  }
}
