# onnx2gguf.py <model dir> <out.gguf> : BERT search model, full-precision ONNX -> GGUF for our core.
# Follows llama.cpp's conversion/bert.py; reads the ONNX file directly, so it needs only numpy.
import sys, json, re, numpy as np
sys.path.insert(0, '/data/home/ogai-e-src/llama-ptq/gguf-py')
import gguf
D, OUT = sys.argv[1], sys.argv[2]
def vint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1; r |= (c & 127) << s; s += 7
        if c < 128: return r, i
def fields(b):
    i = 0
    while i < len(b):
        k, i = vint(b, i); w = k & 7
        if w == 0: v, i = vint(b, i)
        elif w == 2: n, i = vint(b, i); v = b[i:i+n]; i += n
        elif w == 5: v = b[i:i+4]; i += 4
        elif w == 1: v = b[i:i+8]; i += 8
        yield k >> 3, v
graph = next(v for f, v in fields(memoryview(open(D + '/onnx/model.onnx', 'rb').read())) if f == 7)
T, nodes = {}, []
for f, v in fields(graph):
    if f == 5:
        dims, raw, name, ty = [], b'', '', 0
        for g, x in fields(v):
            if g == 1:
                if isinstance(x, int): dims.append(x)
                else:
                    j = 0
                    while j < len(x): d, j = vint(x, j); dims.append(d)
            elif g == 2: ty = x
            elif g == 8: name = bytes(x).decode()
            elif g == 9: raw = x
        if ty == 1 and len(raw): T[name] = np.frombuffer(raw, np.float32).reshape(dims)
    elif f == 1:
        ins, name, op = [], '', ''
        for g, x in fields(v):
            if g == 1: ins.append(bytes(x).decode())
            elif g == 3: name = bytes(x).decode()
            elif g == 4: op = bytes(x).decode()
        nodes.append((op, name, ins))
W = {k: v for k, v in T.items() if k.startswith(('embeddings.', 'encoder.'))}
for op, name, ins in nodes:   # MatMul weights lost their names in export; the node path has them
    m = re.search(r'(encoder)/(layer\.\d+)/(.+)/MatMul$', name)
    if op == 'MatMul' and m and ins[1] in T and ins[1] not in W:
        W['encoder.' + m[2] + '.' + m[3].replace('/', '.') + '.weight'] = T[ins[1]].T
h = json.load(open(D + '/config.json')); L = h['num_hidden_layers']
w = gguf.GGUFWriter(OUT, 'bert'); w.add_name(D.rstrip('/').split('/')[-1])
w.add_block_count(L); w.add_context_length(h['max_position_embeddings']); w.add_embedding_length(h['hidden_size'])
w.add_feed_forward_length(h['intermediate_size']); w.add_head_count(h['num_attention_heads'])
w.add_layer_norm_eps(h['layer_norm_eps']); w.add_causal_attention(False); w.add_pooling_type(gguf.PoolingType.MEAN)
w.add_file_type(gguf.LlamaFileType.ALL_F32); w.add_token_type_count(h['type_vocab_size'])
tj = json.load(open(D + '/tokenizer.json')); vocab = tj['model']['vocab']; assert isinstance(vocab, dict), 'WordPiece only'
special = {a['id'] for a in tj['added_tokens'] if a['special']}
toks, types = [], []
for t, i in sorted(vocab.items(), key=lambda x: x[1]):
    c = i in special; types.append(gguf.TokenType.CONTROL if c else gguf.TokenType.NORMAL)
    toks.append(t if c else t[2:] if t.startswith('##') else '\u2581' + t)
w.add_tokenizer_model('bert'); w.add_tokenizer_pre('jina-v2-en'); w.add_token_list(toks); w.add_token_types(types)
w.add_bos_token_id(vocab['[CLS]']); w.add_eos_token_id(vocab['[SEP]']); w.add_unk_token_id(vocab['[UNK]'])
w.add_sep_token_id(vocab['[SEP]']); w.add_pad_token_id(vocab['[PAD]']); w.add_mask_token_id(vocab['[MASK]'])
names = gguf.get_tensor_name_map(gguf.MODEL_ARCH.BERT, L)
for k in sorted(W):
    n = names.get_name(k, try_suffixes=('.weight', '.bias')); assert n, k
    w.add_tensor(n, np.ascontiguousarray(W[k], np.float32))
print(len(W), 'tensors; expected', 5 + 16 * L)
w.write_header_to_file(); w.write_kv_data_to_file(); w.write_tensors_to_file(); w.close()
