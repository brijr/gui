O=typed/old/src; N=src; run() { bun --preload ./tests/electron-stand-in.ts typed/disk.ts "$@"; }
run hold "$RUNNER_TEMP/plain" $O $N; run kill "$RUNNER_TEMP/kill" $O $N
if [ "$RUNNER_OS" = Windows ]; then run locks "$RUNNER_TEMP/locks" $O $N; exit 0; fi
sudo mkdir -p /mnt/full && sudo mount -t tmpfs -o size=256k,mode=777 tmpfs /mnt/full && run full /mnt/full $O $N
sudo apt-get update -qq; for p in fuse3 libfuse2t64 nfs-kernel-server nfs-common; do sudo apt-get install -y -qq $p > apt.log 2>&1 || tail -2 apt.log; done
pip3 install --break-system-packages -q fusepy; sudo modprobe nfsd || sudo apt-get install -y -qq linux-modules-extra-$(uname -r) > /dev/null
for s in 0.02; do d=$RUNNER_TEMP/slow$s; mkdir -p $d.real $d; python3 typed/slowfs.py $d.real $d $s & sleep 2; echo "each read and write $s s"; run hold $d $O $N; fusermount3 -u $d; done
# A real network drive, the network slowed down
sudo mkdir -p /srv/nfs /mnt/nfs && sudo chmod 777 /srv/nfs && echo '/srv/nfs 127.0.0.1(rw,sync,no_subtree_check,no_root_squash,insecure)' | sudo tee /etc/exports > /dev/null
sudo systemctl restart nfs-kernel-server && sudo mount -t nfs -o vers=4 127.0.0.1:/srv/nfs /mnt/nfs && { sudo tc qdisc add dev lo root netem delay 25ms; run hold /mnt/nfs $O $N; sudo tc qdisc del dev lo root; } || echo "no nfs here"
# A slow disk
sudo modprobe dm-delay && { truncate -s 200M $RUNNER_TEMP/img; l=$(sudo losetup -f --show $RUNNER_TEMP/img); echo "0 $(sudo blockdev --getsz $l) delay $l 0 200" | sudo dmsetup create slowdisk; sudo mkfs.ext4 -q /dev/mapper/slowdisk; sudo mkdir -p /mnt/slowdisk; sudo mount /dev/mapper/slowdisk /mnt/slowdisk; sudo chmod 777 /mnt/slowdisk; run hold /mnt/slowdisk $O $N; } || echo "no dm-delay here"
bun --preload ./tests/electron-stand-in.ts typed/hammer.ts 60 typed/old/src src
