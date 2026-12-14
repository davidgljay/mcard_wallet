import React, { useEffect, useState } from 'react';
import { ScrollView, Text, Pressable, View, StyleSheet, TextInput } from 'react-native';
import { spike } from './spike';

// Throwaway UI: one button per spike step so a human can run it on a real
// browser. Playwright drives window.__spike directly.
export default function App() {
  const [lines, setLines] = useState<string[]>([]);
  const [state, setState] = useState<Record<string, any>>({});
  const [cardHash, setCardHash] = useState('');
  const [recoveryId, setRecoveryId] = useState('');
  useEffect(() => {
    (globalThis as any).__spikeLog = (l: string) => setLines((p) => [...p, l]);
  }, []);
  const run = (name: string, fn: () => Promise<any>) => async () => {
    setLines((p) => [...p, `> ${name}`]);
    try {
      const out = await fn();
      setState((s) => ({ ...s, [name]: out }));
      if (out?.cardHash) setCardHash(out.cardHash);
      if (out?.recoveryId) setRecoveryId(out.recoveryId);
      setLines((p) => [...p, `${name}: ${JSON.stringify(out)}`]);
    } catch (e) {
      setLines((p) => [...p, `${name} FAILED: ${(e as Error).name}: ${(e as Error).message}`]);
    }
  };
  const btn = (name: string, fn: () => Promise<any>) => (
    <Pressable key={name} onPress={run(name, fn)} style={s.btn} testID={`btn-${name}`}>
      <Text style={s.btnText}>{name}</Text>
    </Pressable>
  );
  return (
    <ScrollView style={s.root} contentContainerStyle={{ padding: 16 }}>
      <Text style={s.h}>My Cards runtime spike (step 0.1, web)</Text>
      <Text>Run in this order. Steps 3 to 5 are for the second browser or device.</Text>
      <View style={s.row}>
        {btn('1 env', () => spike.env())}
        {btn('1b bench', () => spike.bench())}
        {btn('2 setup', () => spike.setup())}
      </View>
      <Text>Steps 4 and 5 use these two fields. Step 3 fills them; to approve from another device, type the values shown in that device's log.</Text>
      <TextInput value={cardHash} onChangeText={setCardHash} placeholder="cardHash" style={s.input} testID="in-cardHash" autoCapitalize="none" />
      <TextInput value={recoveryId} onChangeText={setRecoveryId} placeholder="recoveryId" style={s.input} testID="in-recoveryId" autoCapitalize="none" />
      <View style={s.row}>
        {btn('3 start recovery (new device)', () => spike.startRecoveryOnNewDevice())}
        {btn('4 approve (original device)', () => spike.approveEarlyFromOriginalDevice(cardHash, recoveryId))}
        {btn('5 finish recovery (new device)', () => spike.finishRecovery(cardHash, recoveryId, state['2 setup']?.primaryPublicKeyB64 ?? ''))}
      </View>
      <Text selectable style={s.log} testID="log">{lines.join('\n')}</Text>
    </ScrollView>
  );
}
const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },
  h: { fontSize: 20, fontWeight: '700', marginBottom: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 8 },
  input: { borderWidth: 1, borderColor: '#999', padding: 6, marginVertical: 4, fontFamily: 'monospace', fontSize: 12 },
  btn: { backgroundColor: '#222', paddingVertical: 10, paddingHorizontal: 14, borderRadius: 6 },
  btnText: { color: '#fff' },
  log: { fontFamily: 'monospace', fontSize: 12, marginTop: 12 },
});
